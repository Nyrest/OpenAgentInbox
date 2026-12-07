import { decryptSecret, domains, encryptSecret, organization, providerConnections, type Db } from "@openagentinbox/db";
import {
  createInboundProvider, createOutboundProvider, getProviderCapabilities, type ProviderDriver,
} from "@openagentinbox/providers";
import {
  ConflictError, NotFoundError, providerDriverSchema, providerSettingsInputSchema,
  ValidationError, type ActorContext, type ProviderCapabilities,
} from "@openagentinbox/shared";
import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { AuthzService } from "./authz";
import { resolveProviderSettings } from "./provider-settings";

const fieldValues = providerSettingsInputSchema.shape.fields.unwrap();
const name = z.string().trim().min(1).max(120);
const managers = ["owner", "admin"] as const;
type Role = "receive" | "send";
type StoredProvider = typeof providerConnections.$inferSelect;
type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type ProviderReader = Pick<Db, "select">;
type ProviderAdapter = { testConnection(): Promise<void> };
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
  organizationId: z.string(), driver: providerDriverSchema, fields: fieldValues,
});

export type ProviderServiceOptions = {
  env?: Record<string, string | undefined>;
  setupOrganizationId?: string | null;
  createInbound?: (driver: ProviderDriver, fields: Record<string, string>) => ProviderAdapter;
  createOutbound?: (driver: ProviderDriver, fields: Record<string, string>) => ProviderAdapter;
};
const emptyCapabilities: ProviderCapabilities = { receive: false, send: false, deliveryEvents: false };

function parseInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new ValidationError("Invalid provider settings");
  return result.data;
}

export function setupMailConnectionId(organizationId: string) {
  return `setup-mail-${organizationId}`;
}

export function providerWebhookUrl(appUrl: string, providerId: string) {
  return new URL(`/webhooks/providers/${encodeURIComponent(providerId)}`, appUrl).href;
}

function isSetupConnection(row: StoredProvider) {
  return row.id === setupMailConnectionId(row.organizationId);
}

function requireCompleteSettings(
  driver: ProviderDriver, settings: ReturnType<typeof resolveProviderSettings>, usesSetupCredentials: boolean,
) {
  if (!settings.effectiveComplete) throw new ValidationError("Provider settings are incomplete");
  if (driver === "ses" && !usesSetupCredentials && (!settings.effective.accessKeyId || !settings.effective.secretAccessKey)) {
    throw new ValidationError("Organization SES connections require explicit AWS credentials");
  }
  return settings;
}

function sqlCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  if ("code" in error && typeof error.code === "string") return error.code;
  return "cause" in error && error.cause !== error ? sqlCode(error.cause) : undefined;
}

export async function testMailProvider(
  driver: ProviderDriver, fields: Record<string, string>,
  factories: Pick<ProviderServiceOptions, "createInbound" | "createOutbound"> = {},
): Promise<"passed" | "failed" | "unavailable"> {
  const { receive, send } = getProviderCapabilities(driver, fields);
  const tests = [];
  // Cloudflare reception can only be verified by delivering a message to the Worker.
  if (receive && driver !== "cloudflare") {
    const test = async () => (factories.createInbound ?? createInboundProvider)(driver, fields).testConnection();
    tests.push(test());
  }
  if (send) {
    const test = async () => (factories.createOutbound ?? createOutboundProvider)(driver, fields).testConnection();
    tests.push(test());
  }
  if (!tests.length) return "unavailable";
  const results = await Promise.allSettled(tests);
  return results.some((result) => result.status === "rejected") ? "failed" : "passed";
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
      this.domainLinks(this.db, organizationId),
    ]);
    return rows.map((row) => this.view(row, links.get(row.id) ?? []));
  }

  async get(actor: ActorContext, organizationId: string, providerId: string) {
    await this.authorize(actor, organizationId);
    const row = await this.load(organizationId, providerId);
    const links = await this.domainLinks(this.db, organizationId, providerId);
    return this.view(row, links.get(providerId) ?? []);
  }

  async create(actor: ActorContext, organizationId: string, input: z.input<typeof createProviderConnectionSchema>) {
    await this.authorize(actor, organizationId);
    const { driver, fields, name, enabled } = parseInput(createProviderConnectionSchema, input);
    const { effective } = requireCompleteSettings(driver, resolveProviderSettings("mail", {}, {}, { driver, fields }), false);
    return this.db.transaction(async (tx) => {
      await this.lockOrganization(tx, organizationId);
      await this.authz.requireOrganization(actor, organizationId, managers, "providers:manage", tx);
      const [row] = await tx.insert(providerConnections).values({
        organizationId, driver, enabled, name,
        encryptedConfig: this.encrypt(organizationId, driver, effective),
        capabilities: getProviderCapabilities(driver, effective),
      }).onConflictDoNothing().returning();
      if (!row) throw new ConflictError("Provider name is already in use");
      return this.view(row, []);
    });
  }

  /** Called by the platform setup transaction after selecting the bootstrap organization. */
  async saveSetupConnection(
    tx: Transaction, organizationId: string, driver: ProviderDriver,
    manual: Record<string, string>, effective: Record<string, string>, startup: boolean,
  ) {
    const id = setupMailConnectionId(organizationId);
    await this.lockOrganization(tx, organizationId);
    const [current] = await tx.select().from(providerConnections).where(this.scope(organizationId, id)).for("update");
    if (current?.archivedAt) {
      if (startup) return;
      throw new NotFoundError();
    }
    if (startup && current && (!current.enabled || current.driver !== driver)) return;
    const capabilities = getProviderCapabilities(driver, effective);
    if (current?.driver === driver && current.enabled && JSON.stringify(this.readFields(current)) === JSON.stringify(manual)
      && Object.entries(capabilities).every(([key, value]) => current.capabilities[key] === value)) return;
    if (current) this.requireLinkedCapabilities((await this.domainLinks(tx, organizationId, id)).get(id) ?? [], capabilities);
    const values = {
      driver, enabled: true, encryptedConfig: this.encrypt(organizationId, driver, manual),
      capabilities, health: "unknown" as const, lastHealthCheckAt: null, updatedAt: new Date(),
    };
    if (current) {
      await tx.update(providerConnections).set(values).where(this.scope(organizationId, id));
    } else {
      const name = `Setup ${driver.toUpperCase()}`;
      const [created] = await tx.insert(providerConnections).values({ ...values, id, organizationId, name })
        .onConflictDoNothing().returning({ id: providerConnections.id });
      if (!created) await tx.insert(providerConnections).values({
        ...values, id, organizationId, name: `${name} (${crypto.randomUUID().slice(0, 8)})`,
      });
    }
  }

  async update(actor: ActorContext, organizationId: string, providerId: string, input: z.input<typeof updateProviderConnectionSchema>) {
    await this.authorize(actor, organizationId);
    const changes = parseInput(updateProviderConnectionSchema, input);
    try {
      return await this.db.transaction(async (tx) => {
        await this.lockOrganization(tx, organizationId);
        await this.authz.requireOrganization(actor, organizationId, managers, "providers:manage", tx);
        const row = await this.load(organizationId, providerId, tx);
        if (changes.fields && isSetupConnection(row)) throw new ValidationError("Change this connection in the setup guide");
        const links = (await this.domainLinks(tx, organizationId, providerId)).get(providerId) ?? [];
        const { driver, settings } = this.resolveConnection(row, changes.fields);
        let configUpdate = {};
        if (changes.fields) {
          const { effective } = requireCompleteSettings(driver, settings, false);
          const capabilities = getProviderCapabilities(driver, effective);
          this.requireLinkedCapabilities(links, capabilities);
          configUpdate = {
            encryptedConfig: this.encrypt(organizationId, driver, effective),
            capabilities, health: "unknown" as const, lastHealthCheckAt: null,
          };
        } else if (changes.enabled === true) {
          requireCompleteSettings(driver, settings, isSetupConnection(row));
        }
        const [updated] = await tx.update(providerConnections).set({
          ...configUpdate, name: changes.name, enabled: changes.enabled, updatedAt: new Date(),
        }).where(this.scope(organizationId, providerId)).returning();
        if (!updated) throw new NotFoundError();
        return this.view(updated, links);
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
      const row = await this.load(organizationId, providerId, tx);
      if (isSetupConnection(row)) throw new ValidationError("Change this connection in the setup guide");
      if ((await this.domainLinks(tx, organizationId, providerId)).has(providerId)) {
        throw new ConflictError("Provider is used by a domain");
      }
      const now = new Date();
      await tx.update(providerConnections).set({ archivedAt: now, enabled: false, updatedAt: now })
        .where(this.scope(organizationId, providerId));
    });
  }

  async testConnection(
    actor: ActorContext, organizationId: string, input: z.input<typeof testProviderConnectionSchema>, providerId?: string,
  ): Promise<{ status: "passed" | "failed" | "unavailable" }> {
    await this.authorize(actor, organizationId);
    const candidate = parseInput(testProviderConnectionSchema, input);
    const existing = providerId ? await this.load(organizationId, providerId) : undefined;
    if (existing && candidate.driver && existing.driver !== candidate.driver) {
      throw new ValidationError("Provider type is fixed for this connection");
    }
    const driver = existing ? providerDriverSchema.parse(existing.driver) : candidate.driver;
    if (!driver) throw new ValidationError("Select a provider to test");
    const settings = existing ? this.resolveConnection(existing, candidate.fields).settings
      : resolveProviderSettings("mail", {}, {}, { driver, fields: candidate.fields });
    const { effective } = requireCompleteSettings(driver, settings, !!existing && isSetupConnection(existing));
    const startedAt = new Date();
    const status = await testMailProvider(driver, effective, this.options);
    if (status !== "unavailable" && existing && !Object.keys(candidate.fields ?? {}).length) {
      await this.db.update(providerConnections).set({
        health: status === "passed" ? "healthy" : "unhealthy", lastHealthCheckAt: new Date(),
      }).where(and(
        this.scope(organizationId, existing.id), isNull(providerConnections.archivedAt),
        eq(sql`${providerConnections.encryptedConfig}->>'encrypted'`, existing.encryptedConfig.encrypted),
        or(isNull(providerConnections.lastHealthCheckAt), lt(providerConnections.lastHealthCheckAt, startedAt)),
      ));
    }
    return { status };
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
    const capabilities = this.effectiveCapabilities(row, driver, settings);
    return {
      id: row.id, name: row.name, driver, enabled: row.enabled && (capabilities.receive || capabilities.send),
      fields: settings.effective, capabilities,
    };
  }

  /** Trusted worker entry point. The caller scopes the provider using its persisted organization and role. */
  async getRuntimeConnection(organizationId: string, providerId: string, role: Role, db: ProviderReader = this.db) {
    const connection = await this.readConnectionSettings(organizationId, providerId, db);
    if (!connection.enabled || !connection.capabilities[role]) throw new NotFoundError();
    return { ...connection, organizationId };
  }

  async getPlatformSendingConnection() {
    const organizationId = this.options.setupOrganizationId;
    if (!organizationId) throw new NotFoundError();
    return this.getRuntimeConnection(organizationId, setupMailConnectionId(organizationId), "send");
  }

  private authorize(actor: ActorContext, organizationId: string) {
    return this.authz.requireOrganization(actor, organizationId, managers, "providers:manage");
  }

  private async lockOrganization(tx: Transaction, organizationId: string) {
    const [row] = await tx.select({ id: organization.id }).from(organization).where(eq(organization.id, organizationId)).for("update");
    if (!row) throw new NotFoundError();
  }

  private async domainLinks(db: ProviderReader, organizationId: string, providerId?: string) {
    const rows = await db.select({
      id: domains.id, name: domains.name, receive: domains.receiveProviderId, send: domains.sendProviderId,
    }).from(domains).where(and(
      eq(domains.organizationId, organizationId),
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

  private encrypt(organizationId: string, driver: ProviderDriver, fields: Record<string, string>) {
    return { encrypted: encryptSecret(JSON.stringify({ organizationId, driver, fields }), this.options.env?.APP_ENCRYPTION_KEY) };
  }

  private readFields(row: StoredProvider): Record<string, string> {
    const stored = encryptedProviderSettings.parse(JSON.parse(decryptSecret(row.encryptedConfig.encrypted, this.options.env?.APP_ENCRYPTION_KEY)));
    if (stored.organizationId !== row.organizationId || stored.driver !== row.driver) {
      throw new Error("Invalid provider configuration binding");
    }
    return stored.fields;
  }

  private resolveConnection(row: StoredProvider, input?: Record<string, string>) {
    const driver = providerDriverSchema.parse(row.driver);
    const fields = this.readFields(row);
    let env = {};
    if (isSetupConnection(row) && (this.options.setupOrganizationId === undefined || this.options.setupOrganizationId === row.organizationId)) {
      env = this.options.env ?? process.env;
      if (resolveProviderSettings("mail", env, { driver, fields }).driver !== driver) {
        return { driver, settings: resolveProviderSettings("mail", {}, { driver }), needsSetup: true };
      }
    }
    return {
      driver, settings: resolveProviderSettings("mail", env, { driver, fields }, input ? { driver, fields: input } : undefined),
      needsSetup: false,
    };
  }

  private effectiveCapabilities(row: StoredProvider, driver: ProviderDriver, settings: ReturnType<typeof resolveProviderSettings>) {
    if (!settings.effectiveComplete || (!isSetupConnection(row) && driver === "ses" && !settings.effective.accessKeyId)) {
      return emptyCapabilities;
    }
    return getProviderCapabilities(driver, settings.effective);
  }

  private view(row: StoredProvider, domains: DomainLink[]) {
    const { encryptedConfig: _encrypted, capabilities: _cached, ...publicRow } = row;
    const { driver, settings, needsSetup } = this.resolveConnection(row);
    const capabilities = this.effectiveCapabilities(row, driver, settings);
    return {
      ...publicRow, driver, enabled: row.enabled && (capabilities.receive || capabilities.send),
      health: needsSetup ? "unknown" as const : row.health, lastHealthCheckAt: needsSetup ? null : row.lastHealthCheckAt,
      needsSetup,
      fields: settings.publicFields, configuredSecretFields: settings.secretFields, capabilities, domains,
    };
  }
}
