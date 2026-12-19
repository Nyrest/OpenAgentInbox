import { domains, providerConnections, type Db } from "@openagentinbox/db";
import {
  cloudflareChecks, CloudflareApiError, CloudflareSetupClient, cloudflareWorkerName, createLiveDnsResolver, detectDnsHost, detectMailHost,
  lookupNameservers, matchingCloudflareZone, ResendDomainsClient, ResendWebhooksClient, RESEND_WEBHOOK_EVENTS, sesInboundMxRecord, validateAwsCredentials,
  ProviderError, resendKeyAccess, ResendSetupError, type AwsCredentials, type AwsSetupClient, type CloudflareZone, type DnsHost, type LiveDnsResolver, type MailHost,
  type ProviderDriver, type ProviderFetch,
} from "@openagentinbox/providers";
import { ConflictError, NotFoundError, ValidationError, type ActorContext, type ProviderCapabilities } from "@openagentinbox/shared";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { requireAllowedDomain, type AuthzService } from "./authz";
import { MailDeliveryTest, type DeliveryTestStatusInput, type StartDeliveryTestInput } from "./delivery-test";
import { createDomainSchema, DomainDnsUnavailableError, type DomainService } from "./domain-service";
import { domainLinkInputSchema, type DomainSetupService, type DomainSetupView } from "./domain-setup";
import type { MessageService } from "./message-service";
import type { NotificationService } from "./notification-service";
import { providerWebhookUrl, type ProviderService } from "./provider-service";
import { publicOriginProblem, type ProviderSetupService, type SetupStepResult } from "./provider-setup";
import { vendorMessage } from "./vendor-message";

const managers = ["owner", "admin"] as const;
const domainName = z.string().trim().refine((name) => !/[\s:/\\@?#]/.test(name)).pipe(createDomainSchema.shape.name);
const id = z.string().min(1).max(128);
const credential = z.string().trim().min(1).max(4096);
const roles = z.strictObject({ receive: z.boolean(), send: z.boolean() }).refine(({ receive, send }) => receive || send);

export const detectMailDomainInputSchema = z.strictObject({ domain: domainName });
export const connectMailAccountInputSchema = z.discriminatedUnion("driver", [
  z.strictObject({ driver: z.literal("cloudflare"), apiToken: credential, domain: domainName.optional(), roles }),
  z.strictObject({ driver: z.literal("resend"), apiKey: credential, roles }),
  z.strictObject({ driver: z.literal("ses"), region: credential, accessKeyId: credential, secretAccessKey: credential,
    sessionToken: credential.optional(), roles }),
]);
export const startMailDomainInputSchema = domainLinkInputSchema.extend({ domain: domainName, providerId: id });

export type DetectMailDomainInput = z.input<typeof detectMailDomainInputSchema>;
export type ConnectMailAccountInput = z.input<typeof connectMailAccountInputSchema>;
export type StartMailDomainInput = z.input<typeof startMailDomainInputSchema>;

type Connection = { id: string; name: string; driver: ProviderDriver; capabilities: ProviderCapabilities };
type SavedConnection = { connection: Connection; reused: boolean };
type CloudflareInput = Extract<ConnectMailAccountInput, { driver: "cloudflare" }>;
type SesInput = Extract<ConnectMailAccountInput, { driver: "ses" }>;

export type MailDomainDetection = {
  domain: string;
  dnsHost: DnsHost | null;
  mailHost: MailHost | null;
  hasExistingMail: boolean;
  existingDomainId: string | null;
  suggestedSubdomain: string;
  connections: (Connection & { canManageZone: boolean })[];
  recommendation: ProviderDriver;
};
export type ConnectMailAccountResult =
  | ({ ok: true; steps: SetupStepResult[] } & SavedConnection)
  | { ok: false; problem: "invalidCredentials" | "missingPermissions" | "zoneNotFound" | "publicAddress" | "vendor" | "rateLimited" | "permission";
    missingPermissions?: string[]; message?: string };
export type MailOnboardingOptions = {
  publicOrigin: () => Promise<string>;
  fetch?: ProviderFetch;
  createAwsClient?: (credentials: AwsCredentials) => AwsSetupClient;
  dns?: Pick<LiveDnsResolver, "resolveNs" | "resolveMx">;
};

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new ValidationError("Invalid mail setup details");
  return result.data;
}

function normalizedExchange(exchange: string) {
  return exchange.trim().toLowerCase().replace(/\.$/, "");
}

function publicConnection({ id, name, driver, capabilities }: Connection): Connection {
  return { id, name, driver, capabilities };
}

function completed(saved: SavedConnection, steps: SetupStepResult[]): ConnectMailAccountResult {
  // Only pass through messages sanitized by vendorMessage at the point where credentials are available.
  return { ok: true, ...saved, steps };
}

export class MailOnboardingService {
  private readonly dns: Pick<LiveDnsResolver, "resolveNs" | "resolveMx">;
  private readonly deliveryTest: MailDeliveryTest;

  constructor(
    private readonly db: Db,
    private readonly authz: AuthzService,
    private readonly providers: ProviderService,
    private readonly providerSetup: ProviderSetupService,
    private readonly domains: DomainService,
    private readonly domainSetup: DomainSetupService,
    _notifications: NotificationService,
    outbound: Pick<MessageService, "send">,
    private readonly options: MailOnboardingOptions,
  ) {
    this.dns = options.dns ?? createLiveDnsResolver();
    this.deliveryTest = new MailDeliveryTest(db, authz, outbound);
  }

  async detect(actor: ActorContext, organizationId: string, input: DetectMailDomainInput): Promise<MailDomainDetection> {
    await this.authorize(actor, organizationId);
    const { domain } = parse(detectMailDomainInputSchema, input);
    const existing = await this.findDomain(actor, organizationId, domain);
    const [nameservers, mx, rows] = await Promise.all([
      lookupNameservers(this.dns, domain), this.apexMx(domain), this.connectionRows(organizationId, true),
    ]);
    const dnsHost = detectDnsHost(nameservers);
    const mailHost = detectMailHost(mx);
    const inspected = await Promise.all(rows.map(async ({ id }) => {
      try {
        const connection = await this.providers.readConnectionSettings(organizationId, id);
        if (!connection.enabled) return null;
        const receiving = mx.length > 0 && id === existing?.receiveProviderId && connection.capabilities.receive;
        return await this.inspectDomainConnection(connection, domain, receiving);
      } catch (error) {
        if (error instanceof NotFoundError) return null; // Archived after the connection list was read.
        throw error;
      }
    }));
    const available = inspected.filter((result) => result !== null);
    const expectedMx = new Set(available.flatMap(({ exchanges }) => exchanges.map(normalizedExchange)));
    const hasExistingMail = mx.some((exchange) => !expectedMx.has(normalizedExchange(exchange)));
    const enabled = available.map(({ connection }) => connection);
    const single = enabled.length === 1 ? enabled[0] : undefined;
    const recommended = single?.capabilities.receive && single.capabilities.send ? single.driver
      : dnsHost?.id === "cloudflare" ? "cloudflare" : "resend";
    return {
      domain, dnsHost, mailHost, hasExistingMail, existingDomainId: existing?.id ?? null,
      suggestedSubdomain: `agents.${domain}`, connections: enabled, recommendation: recommended,
    };
  }

  private async inspectDomainConnection(
    connection: Awaited<ReturnType<ProviderService["readConnectionSettings"]>>, domain: string, receiving: boolean,
  ) {
    const { apiToken, accountId, apiKey, region } = connection.fields;
    let canManageZone = false;
    let exchanges: string[] = [];
    try {
      if (connection.driver === "cloudflare" && apiToken) {
        const client = new CloudflareSetupClient(apiToken, this.options.fetch);
        const zone = matchingCloudflareZone(await client.listZones(), domain, accountId);
        canManageZone = Boolean(zone);
        if (receiving && zone) {
          const records = await client.requiredRoutingRecords(zone, domain);
          exchanges = records.filter((r) => r.type === "MX" && r.name === domain).map((r) => r.content);
        }
      } else if (receiving && connection.driver === "resend" && apiKey) {
        const found = await new ResendDomainsClient(apiKey, this.options.fetch).find(domain);
        if (found?.receiving && found.name === domain) {
          exchanges = found.records.filter((r) => r.type === "MX" && r.name === domain).map((r) => r.value);
        }
      } else if (receiving && connection.driver === "ses" && region) {
        exchanges = [sesInboundMxRecord(region, domain).value];
      }
    } catch {
      // A provider that cannot confirm its required exchanges cannot establish ownership of the live MX.
    }
    return { connection: { ...publicConnection(connection), canManageZone }, exchanges };
  }

  async connectAccount(actor: ActorContext, organizationId: string, input: ConnectMailAccountInput): Promise<ConnectMailAccountResult> {
    await this.authorize(actor, organizationId);
    await this.authz.requireOrganization(actor, organizationId, managers, "providers:manage");
    const candidate = parse(connectMailAccountInputSchema, input);
    if (actor.domainIds && candidate.driver === "cloudflare" && candidate.domain) {
      await this.findDomain(actor, organizationId, candidate.domain);
    }
    const origin = await this.options.publicOrigin();
    if (candidate.roles.receive || (candidate.driver !== "cloudflare" && candidate.roles.send)) {
      const problem = publicOriginProblem(origin);
      if (problem) return { ok: false, problem: "publicAddress", message: problem };
    }
    switch (candidate.driver) {
      case "cloudflare": return this.connectCloudflare(actor, organizationId, candidate);
      case "resend": return this.connectResend(actor, organizationId, candidate.apiKey, origin, candidate.roles.receive);
      case "ses": return this.connectSes(actor, organizationId, candidate);
    }
  }

  async start(actor: ActorContext, organizationId: string, input: StartMailDomainInput): Promise<DomainSetupView> {
    await this.authorize(actor, organizationId);
    const { domain, providerId, sendProviderId, manual } = parse(startMailDomainInputSchema, input);
    let existing = await this.findDomain(actor, organizationId, domain);
    const connection = await this.providers.readConnectionSettings(organizationId, providerId);
    if (!connection.enabled || (!connection.capabilities.receive && (sendProviderId !== undefined || !connection.capabilities.send))) {
      throw new ValidationError("This mail service is unavailable");
    }
    const sending = sendProviderId ? await this.providers.getRuntimeConnection(organizationId, sendProviderId, "send") : null;
    const cloudflare = connection.driver === "cloudflare" || sending?.driver === "cloudflare";
    if (manual && cloudflare) throw new ValidationError("Cloudflare domains are set up automatically");
    if (!existing) {
      try {
        existing = await this.domains.create(actor, organizationId, { name: domain }, cloudflare);
      } catch (error) {
        if (!(error instanceof ConflictError)) throw error;
        existing = await this.findDomain(actor, organizationId, domain);
        if (!existing) throw error;
      }
    }
    return this.domainSetup.link(actor, organizationId, existing.id, { providerId, sendProviderId, manual });
  }

  startDeliveryTest(actor: ActorContext, organizationId: string, input: StartDeliveryTestInput) {
    return this.deliveryTest.start(actor, organizationId, input);
  }

  deliveryTestStatus(actor: ActorContext, organizationId: string, input: DeliveryTestStatusInput) {
    return this.deliveryTest.status(actor, organizationId, input);
  }

  private async connectCloudflare(actor: ActorContext, organizationId: string, { apiToken, domain, roles }: CloudflareInput): Promise<ConnectMailAccountResult> {
    let client: CloudflareSetupClient;
    let zone: CloudflareZone | undefined;
    let accountId: string;
    let accountName: string | undefined;
    try {
      client = new CloudflareSetupClient(apiToken, this.options.fetch);
      const check = await client.checkToken(undefined, domain);
      if (check.status === "invalid") return { ok: false, problem: "invalidCredentials" };
      if (domain && check.checks.find(c => c.key === "zones")?.state === "missing") return { ok: false, problem: "zoneNotFound" };
      const missingPermissions = check.checks.flatMap(({ key, state }) => {
        const permission = cloudflareChecks[key];
        return permission && state !== "pass" && (key !== "sending" || roles.send) ? [permission] : [];
      });
      if (missingPermissions.length) return { ok: false, problem: "missingPermissions", missingPermissions };
      const zones = domain ? await client.listZones() : [];
      zone = domain ? matchingCloudflareZone(zones, domain) : undefined;
      if (domain && !zone) return { ok: false, problem: "zoneNotFound" };
      const zoneAccount = check.accountId;
      const accounts = await client.listAccounts().catch((error: unknown) => {
        if (zoneAccount) return []; // The zone still identifies the account for a zone-scoped token.
        throw error;
      });
      const account = zoneAccount ? accounts.find(({ id }) => id === zoneAccount) : accounts[0];
      const selected = zoneAccount ?? account?.id;
      if (!selected) return { ok: false, problem: "vendor" };
      accountId = selected;
      accountName = account?.name;
    } catch (error) {
      const invalid = error instanceof ValidationError || (error instanceof CloudflareApiError && error.isPermissionError);
      return { ok: false, problem: invalid ? "invalidCredentials" : "vendor" };
    }
    if (zone) {
      const existing = await this.findConnection(organizationId, "cloudflare", { accountId });
      const workerName = existing?.fields.workerName ?? cloudflareWorkerName(existing?.id ?? accountId);
      try {
        const plan = await client.plan(zone, workerName, { sending: roles.send, domain });
        if (plan.missingPermissions.length) return { ok: false, problem: "missingPermissions", missingPermissions: plan.missingPermissions };
      } catch {
        return { ok: false, problem: "vendor" };
      }
    }
    const name = accountName ? `Cloudflare · ${accountName}` : "Cloudflare";
    let saved = await this.saveConnection(actor, organizationId, "cloudflare", name, { apiToken, accountId }, { accountId }, true, !roles.send);
    if (!roles.receive) return completed(saved, []);
    try {
      const result = await this.providerSetup.cloudflareConnect(actor, organizationId, { connectionId: saved.connection.id });
      saved = { ...saved, connection: publicConnection(await this.providers.get(actor, organizationId, saved.connection.id)) };
      return completed(saved, result.steps);
    } catch {
      return completed(saved, [{ id: "worker", status: "failed" }]);
    }
  }

  private async connectResend(actor: ActorContext, organizationId: string, apiKey: string, origin: string, receive: boolean): Promise<ConnectMailAccountResult> {
    const fields = { apiKey };
    let access;
    try {
      access = await resendKeyAccess(this.options.fetch ?? fetch, apiKey);
    } catch (error) {
      if (error instanceof ResendSetupError && (error.problem === "invalidCredentials" || error.problem === "permission" || error.problem === "rateLimited")) {
        return { ok: false, problem: error.problem };
      }
      return { ok: false, problem: "vendor", message: vendorMessage(error, [apiKey]) };
    }
    if (receive && access === "sending_access") return { ok: false, problem: "permission" };
    const saved = await this.saveConnection(actor, organizationId, "resend", "Resend", fields, fields);
    if (access === "sending_access") return completed(saved, []);
    const { id } = saved.connection;
    let signingSecret: string;
    try {
      const webhook = await new ResendWebhooksClient(apiKey, this.options.fetch).ensure(providerWebhookUrl(origin, id), RESEND_WEBHOOK_EVENTS);
      signingSecret = webhook.signingSecret;
    } catch (error) {
      const problem = error instanceof ResendSetupError ? error.problem : error instanceof ValidationError ? "invalidResponse" : "vendor";
      const message = error instanceof ProviderError && (problem === "vendor" || problem === "endpoint")
        ? vendorMessage(error, [apiKey]) : undefined;
      return completed(saved, [{ id: "events", status: "failed", problem, message }]);
    }
    try {
      const updated = await this.providers.update(actor, organizationId, id, { fields: { webhookSecret: signingSecret } });
      return completed({ ...saved, connection: publicConnection(updated) }, [{ id: "events", status: "done" }]);
    } catch (error) {
      return completed(saved, [{ id: "events", status: "failed", problem: error instanceof ValidationError ? "invalidResponse" : "saveFailed" }]);
    }
  }

  private async connectSes(actor: ActorContext, organizationId: string, input: SesInput): Promise<ConnectMailAccountResult> {
    let credentials: AwsCredentials;
    try {
      credentials = validateAwsCredentials(input);
    } catch (error) {
      if (error instanceof ValidationError) return { ok: false, problem: "invalidCredentials" };
      throw error;
    }
    const { region, accessKeyId, secretAccessKey, sessionToken } = credentials;
    const fields = { region, accessKeyId, secretAccessKey, ...(sessionToken && { sessionToken }) };
    let saved = await this.saveConnection(actor, organizationId, "ses", `Amazon SES · ${region}`, fields, { ...fields, sessionToken }, false);
    const { id: connectionId } = saved.connection;
    const { roles } = input;
    const failedStep = { id: roles.send ? "events" : "storage", status: "failed" } as const;
    try {
      const inspected = await this.providerSetup.awsInspect(actor, organizationId, { connectionId }, this.options.createAwsClient);
      if (!inspected.ok) {
        if (inspected.problem === "invalidKeys") return { ok: false, problem: "invalidCredentials" };
        if (inspected.problem === "accessDenied") return { ok: false, problem: "missingPermissions", missingPermissions: ["ses:GetAccount"] };
        return completed(saved, [{ ...failedStep, message: inspected.message }]);
      }
      const updated = await this.providers.update(actor, organizationId, connectionId, { enabled: true });
      saved = { ...saved, connection: publicConnection(updated) };
      const receiving = roles.receive && inspected.receivingSupported;
      if (!roles.send && !receiving) return completed(saved, [{ id: "storage", status: "failed", problem: "receivingUnavailable" }]);
      const result = await this.providerSetup.awsConnect(actor, organizationId, { connectionId, sending: roles.send, receiving }, this.options.createAwsClient);
      const steps = result.steps;
      if (roles.receive && !receiving) steps.push({ id: "storage", status: "failed", problem: "receivingUnavailable" });
      saved = { ...saved, connection: publicConnection(await this.providers.get(actor, organizationId, connectionId)) };
      return completed(saved, steps);
    } catch {
      return completed(saved, [failedStep]);
    }
  }

  private async saveConnection(
    actor: ActorContext, organizationId: string, driver: ProviderDriver, baseName: string,
    fields: Record<string, string>, match: Record<string, string | undefined>, enabled = true, receiveOnly?: boolean,
  ): Promise<SavedConnection> {
    for (;;) {
      const rows = await this.connectionRows(organizationId);
      const existing = await this.findConnection(organizationId, driver, match, rows);
      if (existing) {
        const updated = await this.providers.update(actor, organizationId, existing.id, { fields, ...(enabled && { enabled }) }, receiveOnly);
        return { connection: publicConnection(updated), reused: true };
      }
      const names = new Set(rows.map(({ name }) => name));
      let name = baseName.slice(0, 120);
      for (let number = 2; names.has(name); number++) {
        const suffix = ` (${number})`;
        name = baseName.slice(0, 120 - suffix.length) + suffix;
      }
      try {
        const created = await this.providers.create(actor, organizationId, { name, driver, fields, enabled }, receiveOnly);
        return { connection: publicConnection(created), reused: false };
      } catch (error) {
        if (!(error instanceof ConflictError)) throw error;
        // Another request reserved the name. Re-read both names and saved credentials before retrying.
      }
    }
  }

  private async findConnection(organizationId: string, driver: ProviderDriver, match: Record<string, string | undefined>, rows?: Awaited<ReturnType<MailOnboardingService["connectionRows"]>>) {
    for (const row of rows ?? await this.connectionRows(organizationId)) {
      if (row.driver !== driver) continue;
      try {
        const connection = await this.providers.readConnectionSettings(organizationId, row.id);
        if (Object.entries(match).every(([key, value]) => connection.fields[key] === value)) return connection;
      } catch (error) {
        if (!(error instanceof NotFoundError)) throw error;
      }
    }
    return undefined;
  }

  private connectionRows(organizationId: string, enabledOnly = false) {
    return this.db.select({ id: providerConnections.id, name: providerConnections.name, driver: providerConnections.driver })
      .from(providerConnections).where(and(eq(providerConnections.organizationId, organizationId), isNull(providerConnections.archivedAt),
        enabledOnly ? eq(providerConnections.enabled, true) : undefined)).orderBy(providerConnections.name, providerConnections.id);
  }

  private async findDomain(actor: ActorContext, organizationId: string, name: string) {
    const [row] = await this.db.select({ id: domains.id, receiveProviderId: domains.receiveProviderId, sendProviderId: domains.sendProviderId })
      .from(domains).where(and(eq(domains.organizationId, organizationId), eq(sql`lower(${domains.name})`, name))).limit(1);
    requireAllowedDomain(actor, row?.id);
    return row;
  }

  private async apexMx(domain: string) {
    try {
      return (await this.dns.resolveMx(domain)).map(({ exchange }) => exchange)
        .filter((exchange) => normalizedExchange(exchange) !== "");
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && (error.code === "ENODATA" || error.code === "ENOTFOUND")) return [];
      throw new DomainDnsUnavailableError();
    }
  }

  private authorize(actor: ActorContext, organizationId: string) {
    return this.authz.requireOrganization(actor, organizationId, managers, "domains:manage");
  }
}
