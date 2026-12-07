import { randomBytes, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { domains, inboxAliases, inboxes, type Db } from "@openagentinbox/db";
import {
  AwsSetupClient, AwsSetupError, CloudflareApiError, CloudflareSetupClient, cloudflareTokenTemplateUrl, cloudflareWorkerName,
  createOutboundProvider, generateCloudflareEmailWorker, lookupMx, ProviderError, sesInboundMxRecord, sesReceivingRegions,
  sesSetupPolicy, validateAwsCredentials, type AwsCredentials, type CloudflareInboundPlan, type CloudflareZone, type ProviderFetch,
} from "@openagentinbox/providers";
import { AppError, ConflictError, NotFoundError, ValidationError, type ActorContext } from "@openagentinbox/shared";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { AuthzService } from "./authz";
import { providerWebhookUrl, type ProviderService } from "./provider-service";

const managers = ["owner", "admin"] as const;
const token = z.string().trim().min(20).max(512);
const zoneId = z.string().regex(/^[A-Za-z\d_-]{1,64}$/);
const connectionId = z.string().min(1).max(128);
const domain = z.string().trim().min(3).max(253);
const awsCredentials = z.strictObject({
  region: z.string().trim().min(1).max(32), accessKeyId: z.string().trim().min(1).max(128), secretAccessKey: z.string().min(1).max(256),
  sessionToken: z.string().min(1).max(4096).optional(),
});

export const cloudflareTokenInputSchema = z.strictObject({ apiToken: token });
export const cloudflarePlanInputSchema = z.strictObject({ apiToken: token, zoneId, connectionId: connectionId.optional() });
export const cloudflareConnectInputSchema = z.strictObject({
  apiToken: token.optional(),
  zoneId,
  connectionId: connectionId.optional(),
  routing: z.enum(["all", "addresses"]).default("all"),
  confirmDnsChanges: z.boolean().default(false),
  replaceCatchAll: z.boolean().default(false),
  enableSending: z.boolean().default(false),
});
export const awsInspectInputSchema = z.strictObject({ credentials: awsCredentials });
export const awsDomainInputSchema = z.strictObject({ credentials: awsCredentials, domain, create: z.boolean().default(false) });
export const awsConnectInputSchema = z.strictObject({
  credentials: awsCredentials, domain, sending: z.boolean(), receiving: z.boolean(),
});
export const mxCheckInputSchema = z.strictObject({ domain, expected: z.string().trim().min(3).max(253) });

export type SetupStepResult = {
  id: "connection" | "worker" | "routing" | "rule" | "sending" | "events" | "storage" | "subscription" | "receiptRule" | "domain";
  status: "done" | "warning" | "failed" | "skipped";
  message?: string;
};

export type ProviderSetupOptions = {
  /** Public origin that vendors call for webhooks. */
  publicOrigin: () => Promise<string>;
  cloudflareFetch?: ProviderFetch;
  createAwsClient?: (credentials: AwsCredentials) => AwsSetupClient;
  /** Adds the domain to the workspace and links the configured provider. */
  onDomainReady?: (
    actor: ActorContext, organizationId: string,
    input: { domain: string; receiveProviderId?: string; sendProviderId?: string; cloudflareToken?: string },
  ) => Promise<string | null>;
};

/** Explains why an origin can't receive vendor webhooks, or returns null when it can. */
export function publicOriginProblem(origin: string): "notHttps" | "notPublic" | null {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return "notPublic";
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || /\.(?:localhost|local|internal|lan|home\.arpa)$/.test(host) || !host.includes(".") && !isIP(host)) {
    return "notPublic";
  }
  if (isIP(host)) {
    const v4 = host.split(".").map(Number);
    const isPrivate = isIP(host) === 6
      ? /^(?:::1?|f[cd]|fe80)/.test(host)
      : v4[0] === 10 || v4[0] === 127 || v4[0] === 0 || (v4[0] === 169 && v4[1] === 254)
        || (v4[0] === 172 && v4[1]! >= 16 && v4[1]! <= 31) || (v4[0] === 192 && v4[1] === 168)
        || (v4[0] === 100 && v4[1]! >= 64 && v4[1]! <= 127);
    if (isPrivate) return "notPublic";
  }
  return url.protocol === "https:" ? null : "notHttps";
}

function vendorMessage(error: unknown): string {
  if (error instanceof AppError || error instanceof ProviderError) return error.message;
  return "Something went wrong while talking to the provider";
}

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new ValidationError("Some setup details are missing or invalid");
  return result.data;
}

export class ProviderSetupService {
  constructor(
    private readonly db: Db,
    private readonly authz: AuthzService,
    private readonly providers: ProviderService,
    private readonly options: ProviderSetupOptions,
  ) {}

  async environment(actor: ActorContext, organizationId: string) {
    await this.authorize(actor, organizationId);
    const origin = await this.options.publicOrigin();
    return {
      publicOrigin: origin,
      publicOriginProblem: publicOriginProblem(origin),
      cloudflareTokenUrl: cloudflareTokenTemplateUrl(),
      sesPolicy: JSON.stringify(sesSetupPolicy, null, 2),
      sesReceivingRegions: [...sesReceivingRegions],
    };
  }

  // ---- Cloudflare -------------------------------------------------------

  async cloudflareZones(actor: ActorContext, organizationId: string, input: unknown) {
    await this.authorize(actor, organizationId);
    const { apiToken } = parse(cloudflareTokenInputSchema, input);
    try {
      const zones = await this.cloudflare(apiToken).listZones();
      return { ok: true as const, zones };
    } catch (error) {
      if ((error instanceof CloudflareApiError && error.isPermissionError) || error instanceof ValidationError) {
        return { ok: false as const, problem: "invalidToken" as const };
      }
      return { ok: false as const, problem: "vendor" as const, message: vendorMessage(error) };
    }
  }

  async cloudflarePlan(actor: ActorContext, organizationId: string, input: unknown): Promise<CloudflareInboundPlan> {
    await this.authorize(actor, organizationId);
    const parsed = parse(cloudflarePlanInputSchema, input);
    const existing = parsed.connectionId ? await this.providers.readStoredFields(actor, organizationId, parsed.connectionId) : undefined;
    if (existing && existing.driver !== "cloudflare") throw new NotFoundError();
    const workerName = parsed.connectionId ? existing?.fields.workerName ?? cloudflareWorkerName(parsed.connectionId) : undefined;
    const client = this.cloudflare(parsed.apiToken);
    try {
      return await client.plan(await this.findZone(client, parsed.zoneId), workerName);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new ValidationError(vendorMessage(error));
    }
  }

  async cloudflareConnect(actor: ActorContext, organizationId: string, input: unknown) {
    await this.authorize(actor, organizationId);
    const parsed = parse(cloudflareConnectInputSchema, input);
    const origin = await this.requirePublicOrigin();

    // Reuse stored setup details when repairing an existing connection.
    let stored: Record<string, string> = {};
    if (parsed.connectionId) {
      const existing = await this.providers.readStoredFields(actor, organizationId, parsed.connectionId);
      if (existing.driver !== "cloudflare") throw new NotFoundError();
      stored = existing.fields;
    }
    const apiToken = parsed.apiToken ?? stored.apiToken;
    if (!apiToken) throw new ValidationError("Connect your Cloudflare account first");
    const routing = parsed.routing;

    const client = this.cloudflare(apiToken);
    let zone: CloudflareZone;
    let plan: CloudflareInboundPlan;
    try {
      zone = await this.findZone(client, parsed.zoneId);
      if (stored.accountId && stored.accountId !== zone.accountId) throw new ValidationError("Select a domain in the provider's Cloudflare account");
      plan = await client.plan(zone, parsed.connectionId ? stored.workerName ?? cloudflareWorkerName(parsed.connectionId) : undefined);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new ValidationError(vendorMessage(error));
    }
    if (plan.missingPermissions.length) return { status: "needsPermissions" as const, plan };
    if ((plan.requiresDnsConfirmation && !parsed.confirmDnsChanges)
      || (routing === "all" && plan.catchAllConflict && !parsed.replaceCatchAll)) {
      return { status: "needsConfirmation" as const, plan };
    }

    const steps: SetupStepResult[] = [];
    const webhookSecret = stored.webhookSecret && Buffer.byteLength(stored.webhookSecret) >= 32
      ? stored.webhookSecret : randomBytes(32).toString("hex");
    const baseFields = { webhookSecret, apiToken, accountId: zone.accountId, routing };
    let id = parsed.connectionId;
    if (id) {
      await this.providers.update(actor, organizationId, id, {
        fields: { ...baseFields, workerName: stored.workerName ?? cloudflareWorkerName(id) }, enabled: true,
      });
    } else {
      const created = await this.createUnique(actor, organizationId, `Cloudflare · ${zone.name}`, (name) => ({
        driver: "cloudflare", name, fields: baseFields,
      }));
      id = created.id;
      await this.providers.update(actor, organizationId, id, { fields: { workerName: cloudflareWorkerName(id) } });
    }
    steps.push({ id: "connection", status: "done" });

    const workerName = stored.workerName ?? cloudflareWorkerName(id);
    const endpoint = providerWebhookUrl(origin, id);
    const run = async (step: SetupStepResult["id"], action: () => Promise<{ warning: string } | void>) => {
      try {
        const outcome = await action();
        steps.push(outcome ? { id: step, status: "warning", message: outcome.warning } : { id: step, status: "done" });
        return true;
      } catch (error) {
        steps.push({ id: step, status: "failed", message: vendorMessage(error) });
        return false;
      }
    };

    const deployed = await run("worker", () => client.uploadWorker(zone.accountId, workerName, generateCloudflareEmailWorker({ endpoint }), webhookSecret));
    const routed = deployed && await run("routing", async () => {
      if (plan.routingEnabled) return;
      const result = await client.enableRouting(plan);
      if (result.status && result.status !== "ready") return { warning: result.status };
    });
    if (!deployed) steps.push({ id: "routing", status: "skipped" });
    if (routed) {
      await run("rule", async () => {
        if (routing === "all") return client.routeCatchAll(zone.id, workerName);
        const addresses = await this.addressesFor(organizationId, zone.name);
        if (!addresses.length) throw new ValidationError(`Create an inbox ending in @${zone.name} first, or route all addresses`);
        await client.routeAddresses(zone.id, workerName, addresses);
      });
    } else {
      steps.push({ id: "rule", status: "skipped" });
    }

    let sendingReady = false;
    if (parsed.enableSending) {
      sendingReady = await run("sending", async () => {
        await createOutboundProvider("cloudflare", { ...stored, ...baseFields }, { fetch: this.options.cloudflareFetch }).testConnection();
      });
    }

    await this.linkDomain(actor, organizationId, steps, {
      domain: zone.name, receiveProviderId: id,
      sendProviderId: sendingReady ? id : undefined, cloudflareToken: apiToken,
    });
    const failed = steps.some((step) => step.status === "failed");
    return { status: failed ? "partial" as const : "completed" as const, connectionId: id, domain: zone.name, steps };
  }

  // ---- Amazon SES -------------------------------------------------------

  async awsInspect(actor: ActorContext, organizationId: string, input: unknown) {
    await this.authorize(actor, organizationId);
    const { credentials } = parse(awsInspectInputSchema, input);
    try {
      validateAwsCredentials(credentials);
    } catch {
      return { ok: false as const, problem: "invalidKeys" as const };
    }
    try {
      return await this.withAws(credentials, async (client) => {
        const account = await client.account();
        const domains = await client.listDomains();
        return { ok: true as const, ...account, receivingSupported: client.receivingSupported, domains };
      }, false);
    } catch (error) {
      if (error instanceof AwsSetupError && error.isPermissionError) return { ok: false as const, problem: "accessDenied" as const };
      return { ok: false as const, problem: "vendor" as const, message: vendorMessage(error) };
    }
  }

  async awsDomain(actor: ActorContext, organizationId: string, input: unknown) {
    await this.authorize(actor, organizationId);
    const parsed = parse(awsDomainInputSchema, input);
    return this.withAws(parsed.credentials, (client) => client.domainIdentity(parsed.domain, parsed.create));
  }

  async awsConnect(actor: ActorContext, organizationId: string, input: unknown) {
    await this.authorize(actor, organizationId);
    const parsed = parse(awsConnectInputSchema, input);
    if (!parsed.sending && !parsed.receiving) throw new ValidationError("Choose sending, receiving, or both");
    const origin = await this.requirePublicOrigin();
    const credentials = validateAwsCredentials(parsed.credentials);
    return this.withAws(credentials, async (client) => {
      const identity = await client.domainIdentity(parsed.domain, false);
      if (!identity.verified) return { status: "needsVerification" as const, domain: identity.domain, steps: [] as SetupStepResult[] };
      const steps: SetupStepResult[] = [];
      const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
      const fields: Record<string, string> = {
        region: credentials.region, accessKeyId: credentials.accessKeyId, secretAccessKey: credentials.secretAccessKey,
      };
      if (credentials.sessionToken) fields.sessionToken = credentials.sessionToken;
      const result: { providerId?: string; mx?: ReturnType<typeof sesInboundMxRecord>; mxLive?: boolean } = {};
      let eventTopic: string | undefined;
      let target: Awaited<ReturnType<AwsSetupClient["prepareReceiving"]>> | undefined;

      if (parsed.sending) {
        try {
          const events = await client.prepareSending(suffix);
          eventTopic = fields.eventsTopicArn = events.topicArn;
          fields.configurationSet = events.configurationSet;
          steps.push({ id: "events", status: "done" });
        } catch (error) {
          steps.push({ id: "events", status: "failed", message: vendorMessage(error) });
        }
      }

      if (parsed.receiving) {
        try {
          target = await client.prepareReceiving(suffix);
          fields.inboundTopicArn = target.topicArn;
          fields.inboundBucket = target.bucket;
          fields.inboundObjectPrefix = target.objectPrefix;
          steps.push({ id: "storage", status: "done" });
        } catch (error) {
          steps.push({ id: "storage", status: "failed", message: vendorMessage(error) });
        }
      }

      if (eventTopic || target) {
        const { id } = await this.createUnique(actor, organizationId, `Amazon SES · ${identity.domain}`, (name) => ({
          driver: "ses", name, fields,
        }));
        result.providerId = id;
        steps.push({ id: "connection", status: "done" });
        const endpoint = providerWebhookUrl(origin, id);
        const subscribe = async (topicArn: string) => {
          try {
            await client.subscribe(topicArn, endpoint);
            steps.push({ id: "subscription", status: "done" });
            return true;
          } catch (error) {
            steps.push({ id: "subscription", status: "failed", message: vendorMessage(error) });
            return false;
          }
        };
        if (eventTopic) {
          steps.push({ id: "sending", status: "done" });
          await subscribe(eventTopic);
        }
        if (target && await subscribe(target.topicArn)) {
          try {
            const activated = await client.activateReceiving(suffix, identity.domain, target);
            steps.push({ id: "receiptRule", status: "done" });
            result.mx = activated.mx;
            result.mxLive = (await lookupMx(identity.domain)).includes(activated.mx.value);
          } catch (error) {
            steps.push({ id: "receiptRule", status: "failed", message: vendorMessage(error) });
          }
        }
        await this.linkDomain(actor, organizationId, steps, {
          domain: identity.domain, receiveProviderId: target ? id : undefined, sendProviderId: eventTopic ? id : undefined,
        });
      }
      const failed = steps.some((step) => step.status === "failed");
      return { status: failed ? "partial" as const : "completed" as const, domain: identity.domain, steps, ...result };
    });
  }

  async checkMx(actor: ActorContext, organizationId: string, input: unknown) {
    await this.authorize(actor, organizationId);
    const parsed = parse(mxCheckInputSchema, input);
    const records = await lookupMx(parsed.domain);
    return { live: records.includes(parsed.expected.toLowerCase()), records };
  }

  // ---- helpers ----------------------------------------------------------

  private authorize(actor: ActorContext, organizationId: string) {
    return this.authz.requireOrganization(actor, organizationId, managers, "providers:manage");
  }

  private async linkDomain(
    actor: ActorContext, organizationId: string, steps: SetupStepResult[],
    input: Parameters<NonNullable<ProviderSetupOptions["onDomainReady"]>>[2],
  ) {
    if (!this.options.onDomainReady || (!input.receiveProviderId && !input.sendProviderId)) return;
    try {
      if (await this.options.onDomainReady(actor, organizationId, input)) return;
    } catch { /* Keep the completed provider steps when registration fails. */ }
    steps.push({ id: "domain", status: "failed", message: "Link this provider from the Domains page" });
  }

  private async requirePublicOrigin(): Promise<string> {
    const origin = await this.options.publicOrigin();
    const problem = publicOriginProblem(origin);
    if (problem) {
      throw new ValidationError(problem === "notHttps"
        ? "Your server address must start with https:// before providers can deliver mail to it"
        : "Your server address isn't reachable from the internet, so providers can't deliver mail to it", { reason: problem });
    }
    return origin;
  }

  private cloudflare(apiToken: string) {
    return new CloudflareSetupClient(apiToken, this.options.cloudflareFetch);
  }

  private async findZone(client: CloudflareSetupClient, id: string): Promise<CloudflareZone> {
    const zone = (await client.listZones()).find((candidate) => candidate.id === id);
    if (!zone) throw new ValidationError("This token can't access that domain");
    return zone;
  }

  private async withAws<T>(credentials: AwsCredentials, run: (client: AwsSetupClient) => Promise<T>, wrapErrors = true): Promise<T> {
    const validated = validateAwsCredentials(credentials);
    const client = this.options.createAwsClient?.(validated) ?? new AwsSetupClient(validated);
    try {
      return await run(client);
    } catch (error) {
      if (!wrapErrors) throw error;
      if (error instanceof AwsSetupError && error.isPermissionError) {
        throw new ValidationError("AWS didn't allow this. Check the access keys and that the policy below is attached.", { aws: error.code });
      }
      if (error instanceof AppError) throw error;
      throw new ValidationError(vendorMessage(error));
    } finally {
      client.close();
    }
  }

  private async addressesFor(organizationId: string, zoneName: string): Promise<string[]> {
    const [domain] = await this.db.select({ id: domains.id }).from(domains).where(and(
      eq(domains.organizationId, organizationId), eq(sql`lower(${domains.name})`, zoneName.toLowerCase()), eq(domains.status, "verified"),
    ));
    if (!domain) return [];
    const [addresses, aliases] = await Promise.all([
      this.db.select({ email: inboxes.email }).from(inboxes).where(and(
        eq(inboxes.organizationId, organizationId), eq(inboxes.domainId, domain.id), eq(inboxes.active, true),
      )),
      this.db.select({ email: inboxAliases.email }).from(inboxAliases).innerJoin(inboxes, and(
        eq(inboxes.organizationId, inboxAliases.organizationId), eq(inboxes.id, inboxAliases.inboxId), eq(inboxes.active, true),
      )).where(and(
        eq(inboxAliases.organizationId, organizationId), eq(inboxAliases.domainId, domain.id), eq(inboxAliases.active, true),
      )),
    ]);
    return [...new Set([...addresses, ...aliases].map(({ email }) => email.toLowerCase()))];
  }

  private async createUnique(
    actor: ActorContext, organizationId: string, baseName: string,
    build: (name: string) => Parameters<ProviderService["create"]>[2],
  ) {
    for (let attempt = 0; attempt < 20; attempt++) {
      const name = attempt === 0 ? baseName : `${baseName} (${attempt + 1})`;
      try {
        return await this.providers.create(actor, organizationId, build(name));
      } catch (error) {
        if (!(error instanceof ConflictError) || error.message !== "Provider name is already in use") throw error;
      }
    }
    throw new ConflictError("Provider name is already in use");
  }
}
