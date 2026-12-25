import { randomBytes } from "node:crypto";
import { decryptSecret, domains, encryptSecret, organization, providerConnections, type backgroundJobs, type Db } from "@openagentinbox/db";
import {
  CloudflareSetupClient, cloudflareWorkerName, createInboundProvider, createOutboundProvider, getProviderCapabilities,
  generateCloudflareEmailWorker, managedWorkerEndpoint, managedWorkerVersions, WORKER_VERSION,
  ProviderError, ResendSetupError, type CloudflareTokenResult, type ProviderFetch, type ProviderDriver,
} from "@openagentinbox/providers";
import {
  ConflictError, NotFoundError, providerDriverSchema, providerSettingsInputSchema,
  ValidationError, type ActorContext, type ProviderCapabilities,
} from "@openagentinbox/shared";
import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import { domainRestriction, type AuthzService } from "./authz";
import { enqueueCloudflareWorkers } from "./cloudflare-worker";
import { readPublicOrigin } from "./config";
import { publicOriginProblem } from "./provider-setup";
import { resolveMailProviderSettings } from "./provider-settings";
import { connectionSecrets, vendorMessage } from "./vendor-message";

const fieldValues = providerSettingsInputSchema.shape.fields.unwrap();
const name = z.string().trim().min(1).max(120);
const managers = ["owner", "admin"] as const;
type Role = "receive" | "send";
type StoredProvider = typeof providerConnections.$inferSelect;
type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type ProviderReader = Pick<Db, "select">;
type ProviderAdapter = { testConnection(): Promise<void> };
type ProviderTestResult = { cloudflare?: CloudflareTokenResult } & ({ status: "passed" | "unavailable" }
  | { status: "failed"; failed: Role[]; problem?: "permission" | "rateLimited" | "vendor"; message?: string });
type DomainLink = { id: string; name: string; role: Role };

export const createProviderConnectionSchema = z.strictObject({
  name, driver: providerDriverSchema, fields: fieldValues, enabled: z.boolean().optional(),
});
export const updateProviderConnectionSchema = z.strictObject({
  name: name.optional(), fields: fieldValues.optional(), enabled: z.boolean().optional(),
}).refine((input) => Object.keys(input).length > 0);
export const testProviderConnectionSchema = z.strictObject({
  driver: providerDriverSchema.optional(), fields: fieldValues.optional(),
});
const encryptedProviderSettings = z.strictObject({
  organizationId: z.string(), driver: providerDriverSchema, fields: fieldValues, receiveOnly: z.boolean().optional(),
});

export type ProviderServiceOptions = {
  encryptionKey?: string;
  publicOrigin?: () => Promise<string>;
  cloudflareFetch?: ProviderFetch;
  createInbound?: (driver: ProviderDriver, fields: Record<string, string>) => ProviderAdapter;
  createOutbound?: (driver: ProviderDriver, fields: Record<string, string>) => ProviderAdapter;
};
const emptyCapabilities: ProviderCapabilities = { receive: false, send: false, deliveryEvents: false };

function parseInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new ValidationError("Invalid provider settings");
  return result.data;
}

export function providerWebhookUrl(appUrl: string, providerId: string) {
  return new URL(`/webhooks/providers/${encodeURIComponent(providerId)}`, appUrl).href;
}

function requireCompleteSettings(driver: ProviderDriver, settings: ReturnType<typeof resolveMailProviderSettings>) {
  if (driver === "ses" && (!settings.fields.accessKeyId || !settings.fields.secretAccessKey)) {
    throw new ValidationError("Organization SES connections require explicit AWS credentials");
  }
  if (!settings.complete) throw new ValidationError("Provider settings are incomplete");
  return settings;
}

function sqlCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  if ("code" in error && typeof error.code === "string") return error.code;
  return "cause" in error && error.cause !== error ? sqlCode(error.cause) : undefined;
}

async function testMailProvider(
  driver: ProviderDriver, fields: Record<string, string>,
  factories: Pick<ProviderServiceOptions, "createInbound" | "createOutbound"> = {},
): Promise<ProviderTestResult> {
  const { receive, send } = getProviderCapabilities(driver, fields);
  const tests: { role: Role; run: () => Promise<void> }[] = [];
  // A manually configured Cloudflare webhook has no account credentials to probe.
  if (receive && (driver !== "cloudflare" || (fields.accountId && fields.apiToken))) {
    tests.push({ role: "receive", run: () => (factories.createInbound ?? createInboundProvider)(driver, fields).testConnection() });
  }
  if (send) tests.push({ role: "send", run: () => (factories.createOutbound ?? createOutboundProvider)(driver, fields).testConnection() });
  if (!tests.length) return { status: "unavailable" };
  const results = await Promise.allSettled(tests.map(async ({ run }) => run()));
  const failed = tests.filter((_, index) => results[index]?.status === "rejected").map(({ role }) => role);
  const error = results.find(result => result.status === "rejected")?.reason;
  if (driver === "resend" && error instanceof ProviderError) {
    if (error instanceof ResendSetupError && (error.problem === "permission" || error.problem === "rateLimited")) {
      return { status: "failed", failed, problem: error.problem };
    }
    if (error.responseCode !== "401" && error.responseCode !== "400") {
      return { status: "failed", failed, problem: "vendor", message: vendorMessage(error, connectionSecrets(driver, fields)) };
    }
  }
  return failed.length ? { status: "failed", failed } : { status: "passed" };
}

export class ProviderService {
  constructor(
    private readonly db: Db,
    private readonly authz: AuthzService,
    private readonly options: ProviderServiceOptions = {},
  ) {}

  async list(actor: ActorContext, organizationId: string) {
    await this.authorize(actor, organizationId);
    const [rows, links] = await Promise.all([
      this.db.select().from(providerConnections)
        .where(and(eq(providerConnections.organizationId, organizationId), isNull(providerConnections.archivedAt)))
        .orderBy(providerConnections.name, providerConnections.id),
      this.domainLinks(this.db, organizationId, undefined, actor),
    ]);
    return rows.map((row) => this.view(row, links.get(row.id) ?? []));
  }

  async get(actor: ActorContext, organizationId: string, providerId: string) {
    await this.authorize(actor, organizationId);
    const row = await this.load(organizationId, providerId);
    const links = await this.domainLinks(this.db, organizationId, providerId, actor);
    return this.view(row, links.get(providerId) ?? []);
  }

  async create(actor: ActorContext, organizationId: string, input: z.input<typeof createProviderConnectionSchema>, receiveOnly = false) {
    await this.authorize(actor, organizationId);
    const { driver, fields, name, enabled } = parseInput(createProviderConnectionSchema, input);
    const settings = requireCompleteSettings(driver, resolveMailProviderSettings(driver, {}, fields));
    if (driver === "cloudflare" && receiveOnly) settings.capabilities.send = false;
    return this.db.transaction(async (tx) => {
      await this.lockOrganization(tx, organizationId);
      await this.authz.requireOrganization(actor, organizationId, managers, "providers:manage", tx);
      const [row] = await tx.insert(providerConnections).values({
        organizationId, driver, enabled, name,
        encryptedConfig: this.encrypt(organizationId, driver, settings.fields, receiveOnly),
        capabilities: settings.capabilities,
      }).onConflictDoNothing().returning();
      if (!row) throw new ConflictError("Provider name is already in use");
      return this.view(row, []);
    });
  }

  async update(actor: ActorContext, organizationId: string, providerId: string, input: z.input<typeof updateProviderConnectionSchema>, receiveOnly?: boolean) {
    await this.authorize(actor, organizationId);
    const changes = parseInput(updateProviderConnectionSchema, input);
    try {
      return await this.db.transaction(async (tx) => {
        await this.lockOrganization(tx, organizationId);
        await this.authz.requireOrganization(actor, organizationId, managers, "providers:manage", tx);
        const row = await this.load(organizationId, providerId, tx);
        const links = (await this.domainLinks(tx, organizationId, providerId)).get(providerId) ?? [];
        const { driver, settings } = this.resolveConnection(row, changes.fields, receiveOnly);
        let configUpdate = {};
        if (changes.fields) {
          requireCompleteSettings(driver, settings);
          this.requireLinkedCapabilities(links, settings.capabilities);
          const next = this.configUpdate(organizationId, driver, settings);
          const old = driver === "cloudflare" && this.readFields(row);
          const sameWorker = old && ["accountId", "workerName", "webhookSecret"].every(key => old[key] === settings.fields[key]);
          configUpdate = sameWorker ? { ...next, encryptedConfig: { ...row.encryptedConfig, ...next.encryptedConfig },
            ...(row.encryptedConfig.workerIssue && { health: "unhealthy" }) } : next;
        } else if (changes.enabled === true) {
          requireCompleteSettings(driver, settings);
        }
        const [updated] = await tx.update(providerConnections).set({
          ...configUpdate, name: changes.name, enabled: changes.enabled, updatedAt: new Date(),
        }).where(this.scope(organizationId, providerId)).returning();
        if (!updated) throw new NotFoundError();
        if (changes.fields || changes.enabled !== undefined) {
          await tx.update(domains).set({
            setupDetails: sql`(${domains.setupDetails} - 'inboundVerifiedProvider') ||
              ${JSON.stringify({ setupReady: false, inboundTestSince: new Date().toISOString() })}::jsonb`,
          }).where(and(eq(domains.organizationId, organizationId),
            or(eq(domains.receiveProviderId, providerId), eq(domains.sendProviderId, providerId))));
        }
        return this.view(updated, links.filter(({ id }) => !actor.domainIds || actor.domainIds.includes(id)));
      });
    } catch (error) {
      if (sqlCode(error) === "23505") throw new ConflictError("Provider name is already in use");
      throw error;
    }
  }

  async remove(actor: ActorContext, organizationId: string, providerId: string): Promise<void> {
    await this.authorize(actor, organizationId);
    await this.db.transaction(async (tx) => {
      await this.lockOrganization(tx, organizationId);
      await this.authz.requireOrganization(actor, organizationId, managers, "providers:manage", tx);
      await this.load(organizationId, providerId, tx);
      if ((await this.domainLinks(tx, organizationId, providerId)).has(providerId)) {
        throw new ConflictError("Provider is used by a domain");
      }
      const now = new Date();
      await tx.update(providerConnections).set({ archivedAt: now, enabled: false, updatedAt: now })
        .where(this.scope(organizationId, providerId));
    });
  }

  async checkCloudflareToken(actor: ActorContext, organizationId: string, input: { apiToken: string; accountId?: string; domain?: string },
    roles?: Pick<ProviderCapabilities, "receive" | "send">) {
    await this.authorize(actor, organizationId);
    return new CloudflareSetupClient(input.apiToken, this.options.cloudflareFetch).checkToken(input.accountId, input.domain, roles);
  }

  async testConnection(
    actor: ActorContext, organizationId: string, input: z.input<typeof testProviderConnectionSchema>, providerId?: string,
  ): Promise<ProviderTestResult> {
    await this.authorize(actor, organizationId);
    const candidate = parseInput(testProviderConnectionSchema, input);
    const existing = providerId ? await this.load(organizationId, providerId) : undefined;
    if (existing && candidate.driver && existing.driver !== candidate.driver) {
      throw new ValidationError("Provider type is fixed for this connection");
    }
    const driver = existing ? providerDriverSchema.parse(existing.driver) : candidate.driver;
    if (!driver) throw new ValidationError("Select a provider to test");
    const settings = existing ? this.resolveConnection(existing, candidate.fields).settings
      : resolveMailProviderSettings(driver, {}, candidate.fields);
    const { fields } = requireCompleteSettings(driver, settings);
    const startedAt = new Date();
    let result: ProviderTestResult;
    if (driver === "cloudflare" && fields.apiToken && fields.accountId && existing) {
      const authorizedOrigin = await (this.options.publicOrigin?.() ?? readPublicOrigin(this.db));
      await enqueueCloudflareWorkers(this.db, { organizationId, id: existing.id, authorizedOrigin });
      const cloudflare = await this.checkCloudflareToken(actor, organizationId, {
        apiToken: fields.apiToken, accountId: fields.accountId,
      }, settings.capabilities);
      const failed: Role[] = [];
      if (settings.capabilities.receive && (existing.encryptedConfig.workerIssue ||
        cloudflare.checks.some(c => c.key !== "sending" && c.state !== "pass"))) failed.push("receive");
      if (settings.capabilities.send && cloudflare.checks.some(c => c.key === "sending" && c.state !== "pass")) failed.push("send");
      result = failed.length ? { status: "failed", failed, cloudflare } : { status: "passed", cloudflare };
    } else result = await testMailProvider(driver, fields, this.options);
    const { status } = result;
    if (status !== "unavailable" && existing && !Object.keys(candidate.fields ?? {}).length) {
      await this.db.update(providerConnections).set({
        health: status === "passed" ? "healthy" : "unhealthy", lastHealthCheckAt: new Date(),
      }).where(and(
        this.scope(organizationId, existing.id), isNull(providerConnections.archivedAt),
        eq(providerConnections.encryptedConfig, existing.encryptedConfig),
        or(isNull(providerConnections.lastHealthCheckAt), lt(providerConnections.lastHealthCheckAt, startedAt)),
      ));
    }
    return result;
  }

  /** The Worker and webhook verifier must share one secret, including during concurrent setup attempts. */
  async cloudflareWorkerSettings(actor: ActorContext, organizationId: string, providerId: string) {
    await this.authorize(actor, organizationId);
    return this.db.transaction(async (tx) => {
      await this.lockOrganization(tx, organizationId);
      await this.authz.requireOrganization(actor, organizationId, managers, "providers:manage", tx);
      const row = await this.load(organizationId, providerId, tx);
      if (row.driver !== "cloudflare") throw new NotFoundError();
      const stored = this.readFields(row);
      const { accountId, apiToken } = stored;
      if (!accountId || !apiToken) throw new ValidationError("Connect your Cloudflare account first");
      const workerName = stored.workerName ?? cloudflareWorkerName(providerId);
      const webhookSecret = stored.webhookSecret ?? randomBytes(32).toString("hex");
      let encrypted = row.encryptedConfig.encrypted;
      if (!stored.workerName || !stored.webhookSecret) {
        const { settings } = this.resolveConnection(row, { workerName, webhookSecret });
        const update = this.configUpdate(organizationId, "cloudflare", settings);
        encrypted = update.encryptedConfig.encrypted;
        await tx.update(providerConnections).set({
          ...update, updatedAt: new Date(),
        }).where(this.scope(organizationId, providerId));
      }
      return { apiToken, accountId, workerName, webhookSecret, encrypted };
    });
  }

  /** Only report an explicit setup upload for the configuration that was actually deployed. */
  async recordWorkerUpload(organizationId: string, id: string, encrypted: string, endpoint: string) {
    const [saved] = await this.db.update(providerConnections).set({
      encryptedConfig: { encrypted, workerEndpoint: endpoint, workerVersion: WORKER_VERSION },
      health: "unknown", lastHealthCheckAt: null, updatedAt: new Date(),
    }).where(and(this.scope(organizationId, id), eq(providerConnections.driver, "cloudflare"), isNull(providerConnections.archivedAt),
      eq(sql`${providerConnections.encryptedConfig}->>'encrypted'`, encrypted))).returning({ id: providerConnections.id });
    if (!saved) throw new ConflictError("Cloudflare configuration changed during setup");
  }

  /** Trusted job only. Serialize deployment with edits and never put credentials in job payloads. */
  async reconcileCloudflareWorker(job: Pick<typeof backgroundJobs.$inferSelect, "organizationId" | "payload" | "attempts" | "maxAttempts">,
    signal?: AbortSignal, publicOrigin?: (tx: Transaction) => Promise<string>) {
    const { organizationId, payload: { providerId, authorizedOrigin } } = job;
    if (!organizationId || typeof providerId !== "string") throw new Error("Invalid Cloudflare Worker job");
    const reconcile = () => this.db.transaction(async tx => {
      const [row] = await tx.select().from(providerConnections).where(and(this.scope(organizationId, providerId),
        eq(providerConnections.driver, "cloudflare"), eq(providerConnections.enabled, true), isNull(providerConnections.archivedAt)))
        .for("update");
      if (!row || !row.capabilities.receive) return;
      const deployed = row.encryptedConfig.workerVersion;
      if (deployed && !managedWorkerVersions.includes(deployed)) return;
      const { accountId, apiToken, workerName, webhookSecret } = this.readFields(row);
      if (!accountId || !apiToken) return; // Manually installed webhook with no Cloudflare management credentials.
      const name = workerName ?? cloudflareWorkerName(providerId);
      const config = row.encryptedConfig;
      let issue: NonNullable<typeof config.workerIssue> = "worker_download_failed";
      try {
        signal?.throwIfAborted();
        const client = new CloudflareSetupClient(apiToken, this.options.cloudflareFetch);
        const source = await client.workerSource(accountId, name);
        const pending = config.pendingWorkerEndpoint;
        const recovered = pending && source === generateCloudflareEmailWorker({ endpoint: pending });
        const previous = recovered ? pending : managedWorkerEndpoint(source, providerId, config.workerEndpoint);
        if (!previous) {
          issue = "worker_customized";
        } else {
          const origin = authorizedOrigin && publicOrigin ? await publicOrigin(tx) : undefined;
          const endpoint = origin && origin === authorizedOrigin && !publicOriginProblem(origin)
            ? providerWebhookUrl(origin, providerId) : previous;
          const expected = generateCloudflareEmailWorker({ endpoint });
          const current = source === expected && webhookSecret &&
            (recovered || (config.workerVersion === WORKER_VERSION && config.workerEndpoint === endpoint));
          if (current && !config.workerIssue && !pending) return;
          const secret = webhookSecret ?? randomBytes(32).toString("hex");
          if (!current) {
            issue = "worker_upload_failed";
            // Commit intent before PUT. A lost response or commit can leave the new source live.
            if (pending !== endpoint) {
              await tx.update(providerConnections).set({
                encryptedConfig: { ...config, ...(recovered && { workerEndpoint: previous, workerVersion: WORKER_VERSION }),
                  pendingWorkerEndpoint: endpoint },
              }).where(this.scope(organizationId, providerId));
              return "prepared" as const;
            }
            signal?.throwIfAborted();
            await client.uploadWorker(accountId, name, expected, secret);
          }
          const encrypted = workerName && webhookSecret ? config.encrypted : this.configUpdate(organizationId, "cloudflare",
            this.resolveConnection(row, { workerName: name, webhookSecret: secret }).settings).encryptedConfig.encrypted;
          await tx.update(providerConnections).set({
            encryptedConfig: { encrypted, workerVersion: WORKER_VERSION, workerEndpoint: endpoint }, updatedAt: new Date(),
            ...(config.workerIssue && { health: "unknown" as const, lastHealthCheckAt: null }),
          }).where(this.scope(organizationId, providerId));
          return;
        }
      } catch {
        // The runner records a sanitized retry and dead-letters the final attempt.
        signal?.throwIfAborted();
        if (job.attempts < job.maxAttempts) {
          return { retryCode: issue, retryAt: new Date(Date.now() + 30_000 * 2 ** (job.attempts - 1)) };
        }
      }
      await tx.update(providerConnections).set({
        encryptedConfig: { ...config, workerIssue: issue }, health: "unhealthy", lastHealthCheckAt: new Date(), updatedAt: new Date(),
      }).where(this.scope(organizationId, providerId));
      if (issue !== "worker_customized") return { retryCode: issue, retryAt: new Date() };
    });
    // Re-lock and recheck the remote source and authorized origin after committing intent.
    let result = await reconcile();
    while (result === "prepared") result = await reconcile();
    return result;
  }

  /** Server-side only: stored settings, including secrets, for guided setup repairs. */
  async readStoredFields(actor: ActorContext, organizationId: string, providerId: string) {
    await this.authorize(actor, organizationId);
    const row = await this.load(organizationId, providerId);
    return { driver: providerDriverSchema.parse(row.driver), fields: this.readFields(row) };
  }

  /** Trusted server entry point. The caller must authorize or resolve the organization first. */
  async readConnectionSettings(organizationId: string, providerId: string, db: ProviderReader = this.db) {
    const row = await this.load(organizationId, providerId, db);
    const { driver, settings } = this.resolveConnection(row);
    const capabilities = settings.complete ? settings.capabilities : emptyCapabilities;
    return {
      id: row.id, name: row.name, driver, enabled: row.enabled && (capabilities.receive || capabilities.send),
      ...(row.encryptedConfig.workerIssue && { workerIssue: row.encryptedConfig.workerIssue }),
      fields: settings.fields, capabilities,
    };
  }

  /** Trusted worker entry point. The caller scopes the provider using its persisted organization and role. */
  async getRuntimeConnection(organizationId: string, providerId: string, role: Role, db: ProviderReader = this.db) {
    const connection = await this.readConnectionSettings(organizationId, providerId, db);
    if (!connection.enabled || !connection.capabilities[role]) throw new NotFoundError();
    return { ...connection, organizationId };
  }

  private authorize(actor: ActorContext, organizationId: string) {
    return this.authz.requireOrganization(actor, organizationId, managers, "providers:manage");
  }

  private async lockOrganization(tx: Transaction, organizationId: string) {
    const [row] = await tx.select({ id: organization.id }).from(organization).where(eq(organization.id, organizationId)).for("update");
    if (!row) throw new NotFoundError();
  }

  private async domainLinks(db: ProviderReader, organizationId: string, providerId?: string, actor?: ActorContext) {
    const rows = await db.select({
      id: domains.id, name: domains.name, receive: domains.receiveProviderId, send: domains.sendProviderId,
    }).from(domains).where(and(
      eq(domains.organizationId, organizationId),
      actor && domainRestriction(actor, domains.id),
      providerId ? or(eq(domains.receiveProviderId, providerId), eq(domains.sendProviderId, providerId)) : undefined,
    )).orderBy(domains.name, domains.id);
    const links = new Map<string, DomainLink[]>();
    for (const { id, name, receive, send } of rows) {
      for (const [role, connection] of [["receive", receive], ["send", send]] as const) {
        if (!connection || (providerId && providerId !== connection)) continue;
        const list = links.get(connection) ?? [];
        list.push({ id, name, role });
        links.set(connection, list);
      }
    }
    return links;
  }

  private requireLinkedCapabilities(links: DomainLink[], capabilities: ProviderCapabilities) {
    if (links.some(({ role }) => !capabilities[role])) {
      throw new ValidationError("Provider settings must preserve the capabilities used by linked domains");
    }
  }

  private scope(organizationId: string, providerId: string) {
    return and(eq(providerConnections.organizationId, organizationId), eq(providerConnections.id, providerId));
  }

  private async load(organizationId: string, providerId: string, db: ProviderReader = this.db): Promise<StoredProvider> {
    const [row] = await db.select().from(providerConnections)
      .where(and(this.scope(organizationId, providerId), isNull(providerConnections.archivedAt)));
    if (!row) throw new NotFoundError();
    return row;
  }

  private configUpdate(organizationId: string, driver: ProviderDriver, settings: ReturnType<typeof resolveMailProviderSettings> & { receiveOnly: boolean }) {
    return {
      encryptedConfig: this.encrypt(organizationId, driver, settings.fields, settings.receiveOnly),
      capabilities: settings.capabilities, health: "unknown" as const, lastHealthCheckAt: null,
    };
  }

  private encrypt(organizationId: string, driver: ProviderDriver, fields: Record<string, string>, receiveOnly: boolean) {
    return { encrypted: encryptSecret(JSON.stringify({ organizationId, driver, fields, ...(receiveOnly && { receiveOnly }) }), this.options.encryptionKey) };
  }

  private readFields(row: StoredProvider) {
    return this.readConfig(row).fields;
  }

  private readConfig(row: StoredProvider) {
    const stored = encryptedProviderSettings.parse(JSON.parse(decryptSecret(row.encryptedConfig.encrypted, this.options.encryptionKey)));
    if (stored.organizationId !== row.organizationId || stored.driver !== row.driver) {
      throw new Error("Invalid provider configuration binding");
    }
    return stored;
  }

  private resolveConnection(row: StoredProvider, input?: Record<string, string>, receiveOnly?: boolean) {
    const driver = providerDriverSchema.parse(row.driver);
    const stored = this.readConfig(row);
    const settings = resolveMailProviderSettings(driver, stored.fields, input);
    const restricted = driver === "cloudflare" && (receiveOnly ?? stored.receiveOnly ?? false);
    if (restricted) settings.capabilities.send = false;
    return { driver, settings: { ...settings, receiveOnly: restricted } };
  }

  private view(row: StoredProvider, domains: DomainLink[]) {
    const { encryptedConfig: _encrypted, capabilities: _cached, ...publicRow } = row;
    const { driver, settings } = this.resolveConnection(row);
    const capabilities = settings.complete ? settings.capabilities : emptyCapabilities;
    return {
      ...publicRow, driver, enabled: row.enabled && (capabilities.receive || capabilities.send),
      ...(row.encryptedConfig.workerIssue && { workerIssue: row.encryptedConfig.workerIssue }),
      fields: settings.publicFields, configuredSecretFields: settings.secretFields, capabilities, domains,
    };
  }
}
