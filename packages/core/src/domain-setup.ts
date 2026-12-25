import { decryptSecret, inboxes, inboxAliases, domainDnsRecords, domains, encryptSecret, member, organization, providerConnections, type Db } from "@openagentinbox/db";
import {
  AwsSetupClient, AwsSetupError, CloudflareApiError, CloudflareDnsService, CloudflareSetupClient, cloudflareDnsTokenTemplateUrl, cloudflareWorkerName, createLiveDnsResolver,
  cloudflareRuleLimit, detectDnsHost, detectMailHost, lookupNameservers, matchingCloudflareZone, ProviderError, requiredRuleCount, ResendDomainsClient, sesInboundMxRecord, sesMailFromRecords, validateAwsCredentials,
  isDmarc, isSpf, joinTxtAnswers, matchesDnsRecord, normalizeDnsHost as clean,
  type AwsCredentials, type CloudflareInboundPlan, type CloudflareDnsEntry, type CloudflareZone, type DnsHost, type LiveDnsResolver, type MailHost, type ProviderDriver, type ProviderFetch,
} from "@openagentinbox/providers";
import { AppError, ConflictError, NotFoundError, providerCapabilitiesSchema, providerDriverSchema, ValidationError, type ActorContext } from "@openagentinbox/shared";
import { and, eq, exists, gte, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import { domainRestriction, type AuthzService } from "./authz";
import { enqueueCloudflareWorkers } from "./cloudflare-worker";
import { DomainDnsUnavailableError, publicDomain, type DomainService, type PublicDomain } from "./domain-service";
import { NotificationService } from "./notification-service";
import { providerWebhookUrl, type ProviderService } from "./provider-service";
import { probeWebhookEndpoint } from "./webhook-probe";
import { connectionSecrets, vendorMessage } from "./vendor-message";

const managers = ["owner", "admin"] as const;
const id = z.string().min(1).max(128);

export const domainLinkInputSchema = z.strictObject({
  providerId: id.nullable(),
  sendProviderId: id.nullable().optional(),
  manual: z.boolean().optional(),
});
export const domainDnsTokenInputSchema = z.strictObject({ apiToken: z.string().trim().min(20).max(512) });
export const domainAutoConfigureInputSchema = z.strictObject({
  confirmPlus: z.strictObject({ providerId: id, zoneId: id }).optional(),
  confirmationToken: z.string().min(1).max(2048).optional(),
  expiresAt: z.iso.datetime().optional(),
});

/** Why a record is needed, in terms the UI explains to people. */
export type SetupRecordPurpose = "ownership" | "receiving" | "signing" | "senderPolicy" | "dmarc" | "returnPath";
/**
 * ok: the record is live. missing: add it. update: an existing record at this name must change (for example SPF).
 * replace: other records at this name must be removed (for example MX records pointing at another mail service).
 */
export type SetupRecordState = "ok" | "missing" | "update" | "replace";
export type SetupRecord = {
  id: string;
  purpose: SetupRecordPurpose;
  group: "verification" | "sending" | "receiving";
  provider: string | null;
  type: "MX" | "TXT" | "CNAME";
  name: string;
  host: string;
  value: string;
  priority?: number;
  state: SetupRecordState;
  current: string[];
  optional: boolean;
};
export type ServiceStatus = "ready" | "pending" | "action" | "info" | "error";
export type ServiceReason =
  | "cloudflareCatchAllConflict" | "cloudflareRoutingChoice" | "cloudflareRoutingOff" | "cloudflareAwaitingAddresses"
  | "cloudflareManagesSending" | "cloudflareSendingPermission"
  | "cloudflareSubdomainLiteralOnly" | "cloudflareRuleLimit" | "cloudflareNonCloudflareMx" | "cloudflareDomainLimit"
  | "cloudflareSendingPreview"
  | "resendReceivingOff" | "resendSendingOff" | "resendNotAdded"
  | "awaitingInboundTest" | "cloudflareZoneInactive"
  | "sesNotAdded" | "sesReceivingRegion" | "vendorError";
type MailPlan = {
  routing?: { client: CloudflareSetupClient; plan: CloudflareInboundPlan };
  sending?: { client: CloudflareSetupClient; zone: CloudflareZone; reviewed: CloudflareDnsEntry[]; existing: Map<string, CloudflareDnsEntry[]> };
  plus?: { client: CloudflareSetupClient; zoneId: string; providerId: string };
  blocked?: boolean;
};
type CloudflareRouting = "all" | "addresses";
type SetupCheck = {
  readOnlyProviders?: boolean;
  actor?: ActorContext;
  routing?: CloudflareRouting;
  notify?: boolean;
  prepareNative?: boolean;
};
type ProviderRole = "receive" | "send";
export type ServiceLink = {
  role: ProviderRole;
  id: string;
  name: string;
  driver: ProviderDriver;
  status: ServiceStatus;
  reason?: ServiceReason;
  workerIssue?: RuntimeSettings["workerIssue"];
  previewErrors?: string[];
  message?: string;
  requiresDashboard?: boolean;
  canUseAddresses?: boolean;
};
export type DomainAutomation = {
  provider: "cloudflare";
  state: "ready" | "needsToken";
  tokenUrl: string;
};
export type NativeSetting = {
  key: string;
  provider: ProviderDriver;
  role: ProviderRole;
  state: "ok" | "action" | "notNeeded" | "unknown";
  issue?: "challenged" | "unreachable" | "unexpected";
  host?: string;
  value?: string | boolean | number;
  fix?: "auto" | "dashboard";
  dashboardUrl?: string;
};
const cloudflareKeys = {
  receive: ["routingEnabled", "routingMode", "catchAllTarget", "addressRules", "subaddressing", "webhookEndpoint"],
  send: ["sendingDomain", "dropSuppressedRecipients", "previewEnabled", "dmarc", "recipientMode"],
} as const;
const cloudflareDashboard = {
  receive: "https://dash.cloudflare.com/?to=/:account/email-service/routing",
  send: "https://dash.cloudflare.com/?to=/:account/email-service/sending",
  dns: "https://dash.cloudflare.com/?to=/:account/:zone/dns/records",
};

const setupProgress = z.object({ total: z.number(), verified: z.number() });
export type DomainSetupView = {
  domain: PublicDomain;
  native: NativeSetting[];
  cloudflareRecords?: CloudflareDnsEntry[];
  plusApproval?: { providerId: string; zoneId: string };
  manual?: boolean;
  dnsHost: DnsHost | null;
  mailHost: MailHost | null;
  services: { receiving: ServiceLink | null; sending: ServiceLink | null };
  connections: Connection[];
  records: SetupRecord[];
  progress: z.infer<typeof setupProgress>;
  automation: DomainAutomation | null;
  /** Following the plan moves incoming mail away from the mail service the domain uses today. */
  replacesMailHost: boolean;
  ready: boolean;
};
export type DomainSetupOptions = {
  /** Secret that signs DNS change previews so only the reviewed changes can be applied. */
  confirmationSecret: string;
  publicOrigin?: () => Promise<string>;
  encryptionKey?: string;
  dns?: LiveDnsResolver;
  fetch?: ProviderFetch;
  createAwsClient?: (credentials: AwsCredentials) => AwsSetupClient;
  notifications?: NotificationService;
};

type DomainRow = typeof domains.$inferSelect;
type RuntimeSettings = Awaited<ReturnType<ProviderService["readConnectionSettings"]>>;
type Connection = Omit<RuntimeSettings, "fields">;
type Lookups = ReturnType<DomainSetupService["lookups"]>;
type PlannedRecord = Omit<SetupRecord, "state" | "current" | "host" | "id"> & { providerReady?: boolean };

const dmarcBaseline = "v=DMARC1; p=none";
/**
 * The records the guided setup asks for: the ownership proof plus the records the linked services need.
 * DMARC is only recommended and extra records people track themselves aren't requirements, so neither counts.
 */
const requiredSetupRecord = sql`(
  (${domainDnsRecords.type} = 'TXT' and ${domainDnsRecords.name} = ('_openagentinbox.' || ${domains.name}))
  or (${domainDnsRecords.details}->>'source' = 'setup' and coalesce(${domainDnsRecords.details}->>'purpose', '') <> 'dmarc')
)`;
const ownershipRecord = (domain: Pick<DomainRow, "id" | "name">) => and(
  eq(domainDnsRecords.domainId, domain.id), eq(domainDnsRecords.type, "TXT"), eq(domainDnsRecords.name, `_openagentinbox.${domain.name}`),
);
const unquote = (value: string) => value.trim().replace(/^"|"$/g, "");

function dnsRecordKey(record: CloudflareDnsEntry) {
  const value = record.type === "TXT" ? unquote(record.content) : clean(record.content);
  return JSON.stringify([record.type, clean(record.name), value, record.priority]);
}

function dnsRecordsDiffer(reviewed: CloudflareDnsEntry[], actual: CloudflareDnsEntry[]) {
  const sorted = (records: CloudflareDnsEntry[]) => records.map((record) => JSON.stringify([dnsRecordKey(record), record.ttl])).sort();
  return JSON.stringify(sorted(reviewed)) !== JSON.stringify(sorted(actual));
}

function hostLabel(name: string, domain: string) {
  return name === domain ? "@" : name.endsWith(`.${domain}`) ? name.slice(0, -(domain.length + 1)) : name;
}

function zoneTxt(value: string): string {
  const bytes = Buffer.from(value);
  const chunks = [];
  for (let i = 0; i < bytes.length || i === 0; i += 255) {
    const escaped = [...bytes.subarray(i, i + 255)].map((byte) => {
      if (byte === 34 || byte === 92) return `\\${String.fromCharCode(byte)}`;
      return byte < 32 || byte > 126 ? `\\${String(byte).padStart(3, "0")}` : String.fromCharCode(byte);
    }).join("");
    chunks.push(`"${escaped}"`);
  }
  return chunks.join(" ");
}

export function toBindZoneFile(_domainName: string, records: SetupRecord[]): { content: string; included: number; manual: SetupRecord[] } {
  const missing = records.filter((record) => record.state === "missing");
  const manual = records.filter((record) => record.state === "update" || record.state === "replace");
  const lines = ["$TTL 3600"];
  for (const [group, title] of [["verification", "Verification"], ["sending", "Sending"], ["receiving", "Receiving"]] as const) {
    const matching = missing.filter((record) => record.group === group);
    if (!matching.length) continue;
    lines.push(`; ${title}`);
    for (const record of matching) {
      const target = record.value === "." ? "." : `${clean(record.value)}.`;
      const value = record.type === "TXT" ? zoneTxt(record.value)
        : record.type === "MX" ? `${record.priority ?? 10} ${target}` : target;
      lines.push(`${clean(record.name)}. IN ${record.type} ${value}`);
    }
  }
  if (manual.length) {
    lines.push("; Not included — change these by hand in your DNS provider:");
    for (const record of manual) {
      const name = `${clean(record.name)}.`;
      const value = record.value.replace(/[\r\n]+/g, " ");
      lines.push(`; ${record.type} ${name} ${value}`);
      if (record.state === "replace") lines.push(`;   remove the other MX records at ${name}`);
      else if (record.type === "TXT" && isSpf(record.value)) lines.push(";   replace your existing SPF record with this value");
    }
  } else if (!missing.length) {
    lines.push("; All required records are already in place.");
  }
  return { content: `${lines.join("\n")}\n`, included: missing.length, manual };
}

/** Adds the mechanisms a provider needs to an existing SPF record, before its final "all" or redirect. */
export function mergeSpfMechanisms(existing: string, wanted: string): string {
  const terms = unquote(existing).split(/\s+/).filter(Boolean);
  const have = new Set(terms.map((term) => term.toLowerCase()));
  const additions = unquote(wanted).split(/\s+/).slice(1)
    .filter((term) => !/^[+\-~?]?all$/i.test(term) && !/^redirect=/i.test(term) && !have.has(term.toLowerCase()));
  if (!additions.length) return terms.join(" ");
  const end = terms.findIndex((term) => /^[+\-~?]?all$/i.test(term) || /^redirect=/i.test(term));
  if (end === -1) return [...terms, ...additions].join(" ");
  terms.splice(end, 0, ...additions);
  return terms.join(" ");
}

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new ValidationError("Some details are missing or invalid");
  return result.data;
}

/**
 * Guided domain setup: works out which DNS records the domain's receiving and sending services need,
 * checks them against live DNS, prepares the vendor side (SES identities, Resend domains), and can
 * apply the records through Cloudflare after the user reviews any MX or SPF change.
 */
export class DomainSetupService {
  private readonly dns: LiveDnsResolver;
  private readonly notifications: NotificationService;

  constructor(
    private readonly db: Db,
    private readonly authz: AuthzService,
    private readonly providers: ProviderService,
    private readonly domainService: DomainService,
    private readonly options: DomainSetupOptions,
  ) {
    this.dns = options.dns ?? createLiveDnsResolver();
    this.notifications = options.notifications ?? new NotificationService(db, authz);
  }

  /** Domains with their linked services and the record progress saved by the last check. */
  async summaries(actor: ActorContext, organizationId: string) {
    await this.authz.requireOrganization(actor, organizationId, managers, "domains:manage");
    const visible = and(eq(domains.organizationId, organizationId), domainRestriction(actor, domains.id));
    const [rows, connections, counts] = await Promise.all([
      this.db.select().from(domains).where(visible).orderBy(domains.name, domains.id),
      this.connections(organizationId),
      this.db.select({
        domainId: domainDnsRecords.domainId,
        total: sql<number>`count(*)::int`,
        verified: sql<number>`count(*) filter (where ${domainDnsRecords.status} = 'verified')::int`,
      }).from(domainDnsRecords).innerJoin(domains, eq(domains.id, domainDnsRecords.domainId))
        .where(and(visible, sql`${domains.setupDetails}->'progress' is null`, requiredSetupRecord))
        .groupBy(domainDnsRecords.domainId),
    ]);
    const byId = new Map(connections.map((connection) => [connection.id, connection]));
    const countBy = new Map(counts.map((row) => [row.domainId, row]));
    return rows.map((row) => {
      const receiving = row.receiveProviderId ? byId.get(row.receiveProviderId) : undefined;
      const sending = row.sendProviderId ? byId.get(row.sendProviderId) : undefined;
      // Older domains have only the saved record rows until their first check after upgrade.
      const count = setupProgress.safeParse(row.setupDetails.progress).data ?? countBy.get(row.id);
      return {
        ...publicDomain(row),
        setupReady: row.status === "verified" && row.setupDetails.setupReady === true
          && (!row.receiveProviderId || receiving?.driver === "cloudflare" || row.setupDetails.inboundVerifiedProvider === row.receiveProviderId)
          && count?.verified === count?.total,
        receiving: receiving ? { id: receiving.id, name: receiving.name, driver: receiving.driver } : null,
        sending: sending ? { id: sending.id, name: sending.name, driver: sending.driver } : null,
        records: { total: count?.total ?? 0, verified: count?.verified ?? 0 },
      };
    });
  }

  /** Reads the current state without changing anything at vendors or in DNS. */
  async view(actor: ActorContext, organizationId: string, domainId: string): Promise<DomainSetupView> {
    await this.authz.requireDomainManagement(actor, organizationId, domainId);
    const domain = await this.load(organizationId, domainId);
    const { view, zoneOwnership, legacyProof } = await this.compute(organizationId, domain, false, { actor });
    if (zoneOwnership !== undefined && (legacyProof || domain.status !== (zoneOwnership ? "verified" : "failed"))) {
      const { dnsRecords: _records, observedMx: _mx, ...verified } =
        await this.domainService.verifyForSetup(domain, actor, zoneOwnership);
      view.domain = verified;
    }
    return view;
  }

  async zoneFile(actor: ActorContext, organizationId: string, domainId: string) {
    const { domain, records } = await this.view(actor, organizationId, domainId);
    const { content, included, manual } = toBindZoneFile(domain.name, records.filter((record) => record.provider !== "cloudflare"));
    return {
      filename: `${domain.name}.zone`, content, included,
      manual: manual.map(({ type, name, value, state }) => ({ type, name, value, state })),
    };
  }

  /**
   * Prepares vendors for the linked services, saves the records the domain needs, and checks them in live DNS.
   * Safe to call repeatedly: it only adds what's missing at the vendors.
   */
  async check(actor: ActorContext, organizationId: string, domainId: string, routing?: CloudflareRouting, prepareNative = true): Promise<DomainSetupView> {
    await this.authz.requireDomainManagement(actor, organizationId, domainId);
    return (await this.checkDomain(organizationId, await this.load(organizationId, domainId), { actor, routing, prepareNative })).view;
  }

  /** Inbox writes are already committed. Provider failures are retried by recheckPending. */
  async syncCloudflareAddresses(organizationId: string, domainId: string, refreshReady = false): Promise<void> {
    try {
      const result = await this.reconcileAddresses(organizationId, domainId);
      if (result.cloudflare && (refreshReady || result.recovered)) {
        await this.checkDomain(organizationId, await this.load(organizationId, domainId), { readOnlyProviders: true });
      }
    } catch (error) {
      if (!(error instanceof NotFoundError)) {
        console.warn(JSON.stringify({ event: "domain.cloudflare_address_sync_failed", organizationId, domainId }));
      }
    }
  }

  private async reconcileAddresses(organizationId: string, domainId: string) {
    const result = await this.db.transaction(async tx => {
      // Web and worker processes share this lock. Never use a caller's pre-lock address snapshot.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"cloudflare-addresses:" + domainId}, 0))`);
      const scope = this.scope(organizationId, domainId);
      const [domain] = await tx.select().from(domains).where(scope);
      if (!domain?.receiveProviderId) return { cloudflare: false };
      const connection = await this.providers.readConnectionSettings(organizationId, domain.receiveProviderId, tx);
      if (connection.driver !== "cloudflare") return { cloudflare: false };
      const current = and(scope, eq(domains.receiveProviderId, connection.id));
      const recovered = !!domain.setupDetails.cloudflareAddressRetry;
      try {
        const used = await this.syncAddressRules(tx, domain, connection);
        if (recovered) {
          await tx.update(domains).set({ setupDetails: sql`${domains.setupDetails} - 'cloudflareAddressRetry'` }).where(current);
        }
        return { cloudflare: true, used, recovered };
      } catch (error) {
        const reason = error instanceof ProviderError && error.responseCode === "cloudflareRuleLimit" ? "cloudflareRuleLimit" : "vendorError";
        const failure = { setupReady: false, cloudflareAddressRetry: reason };
        await tx.update(domains).set({
          setupCheckedAt: sql`now()`, setupDetails: sql`${domains.setupDetails} || ${JSON.stringify(failure)}::jsonb`,
        }).where(current);
        // Commit the retry marker before reporting the failure to the setup UI.
        return { error };
      }
    });
    if ("error" in result) throw result.error;
    return result;
  }

  private async syncAddressRules(tx: Pick<Db, "select">, domain: DomainRow, connection: RuntimeSettings) {
    const { id, enabled, capabilities, fields } = connection;
    const { apiToken, accountId } = fields;
    if (!enabled || !capabilities.receive || !apiToken || !accountId) throw new ValidationError("This provider is disabled");
    if (domain.setupDetails.cloudflareAllProvider === id) return;
    const { emails, hasCatchAll } = await this.addressesFor(domain, tx);
    const client = new CloudflareSetupClient(apiToken, this.options.fetch);
    const zone = matchingCloudflareZone(await client.listZones(), domain.name, accountId);
    if (!zone) throw new ValidationError("No matching Cloudflare zone");
    const worker = fields.workerName ?? cloudflareWorkerName(id);
    if (domain.name === zone.name) {
      const plan = await client.plan(zone, worker, { domain: domain.name });
      if (plan.missingPermissions.length) throw new ValidationError("This Cloudflare token lacks the permissions needed to configure Email Routing");
      if (plan.catchAllConflict) {
        if (hasCatchAll) return;
      } else if (domain.setupDetails.cloudflareAddressProvider !== id && (!plan.routesAddresses || (plan.catchAll?.enabled && plan.catchAll.action === "worker"))) return;
    }
    return client.routeAddresses(zone.id, worker, emails, domain.name);
  }

  async recheckPending(limit = 50): Promise<{ checked: number; becameReady: string[] }> {
    const requiredPending = this.db.select({ id: domainDnsRecords.id }).from(domainDnsRecords).where(and(
      eq(domainDnsRecords.domainId, domains.id), requiredSetupRecord,
      ne(domainDnsRecords.status, "verified"),
    ));
    const rows = await this.db.select().from(domains).where(and(
      or(sql`${domains.setupDetails} ? 'cloudflareAddressRetry'`, and(
        or(isNotNull(domains.receiveProviderId), isNotNull(domains.sendProviderId)),
        or(ne(domains.status, "verified"), exists(requiredPending), sql`${domains.setupDetails}->>'setupReady' = 'false'`),
        gte(domains.createdAt, new Date(Date.now() - 14 * 24 * 60 * 60_000)),
      )),
    )).orderBy(sql`${domains.setupCheckedAt} ASC NULLS FIRST`, domains.createdAt, domains.id).limit(limit);
    const becameReady: string[] = [];
    for (const row of rows) {
      try {
        const retry = !!row.setupDetails.cloudflareAddressRetry;
        if (retry) await this.reconcileAddresses(row.organizationId, row.id);
        const domain = retry ? await this.load(row.organizationId, row.id) : row;
        const { transitioned } = await this.checkDomain(row.organizationId, domain, { notify: true, readOnlyProviders: retry });
        if (transitioned) becameReady.push(row.id);
      } catch (error) {
        if (!(error instanceof NotFoundError || error instanceof ConflictError)) {
          console.warn(JSON.stringify({ event: "domain.recheck_failed", organizationId: row.organizationId, domainId: row.id }));
        }
      }
    }
    return { checked: rows.length, becameReady };
  }

  private async checkDomain(organizationId: string, domain: DomainRow, options: SetupCheck) {
    // The setup screen also checks on open. Only a deliberate change may move the Worker to this server.
    if (domain.receiveProviderId) await enqueueCloudflareWorkers(this.db, {
      organizationId, id: domain.receiveProviderId,
      authorizedOrigin: options.actor && options.prepareNative
        ? await this.options.publicOrigin?.().catch(() => undefined) : undefined,
    });
    // Record attempts independently of DNS availability and the later verification transaction.
    await this.db.update(domains).set({ setupCheckedAt: sql`now()` }).where(this.scope(organizationId, domain.id));
    const { view: prepared, zoneOwnership } = await this.compute(organizationId, domain, !options.readOnlyProviders, options);
    let transitioned = false;
    try {
      const { dnsRecords: _records, observedMx: _mx, ...verified } = await this.domainService.verifyForSetup(
        domain, options.actor, zoneOwnership, async (tx, verified) => {
          await this.saveRecords(tx, prepared);
          const receiving = prepared.services.receiving;
          const failedProbe = receiving?.driver === "cloudflare"
            && (receiving.status === "error" || receiving.reason === "cloudflareRuleLimit");
          prepared.ready &&= verified.status === "verified" && !verified.setupDetails.cloudflareAddressRetry;
          transitioned = prepared.ready && verified.setupDetails.setupReady !== true;
          const snapshot = { setupReady: prepared.ready, progress: prepared.progress,
            ...(failedProbe ? { cloudflareAddressRetry: receiving.reason ?? "vendorError" } : {}) };
          await tx.update(domains).set({ setupDetails: sql`${domains.setupDetails} || ${JSON.stringify(snapshot)}::jsonb` })
            .where(this.scope(organizationId, domain.id));
          if (transitioned && options.notify) {
            await this.notifications.notifyOrganizationAdmins(organizationId, { kind: "domain.ready", data: { domainName: domain.name } }, tx);
          }
        },
      );
      prepared.domain = verified;
    } catch (error) {
      if (!(error instanceof DomainDnsUnavailableError)) throw error;
      // DNS lookups failed temporarily; the view below still reports what could be read.
      prepared.ready = false;
    }
    return { view: prepared, transitioned };
  }

  /** Omit sendProviderId to use every supported direction of a single service. */
  async link(actor: ActorContext, organizationId: string | undefined, domainId: string, input: unknown): Promise<DomainSetupView> {
    organizationId ??= actor.organizationId ?? await this.organizationForDomain(actor, domainId);
    await this.authz.requireDomainManagement(actor, organizationId, domainId);
    const parsed = parse(domainLinkInputSchema, input);
    await this.saveLinks(actor, organizationId, domainId, parsed);
    return this.check(actor, organizationId, domainId);
  }

  /** Saves a Cloudflare token that can edit this domain's DNS, so records can be added in one click. */
  async connectCloudflare(actor: ActorContext, organizationId: string, domainId: string, input: unknown) {
    await this.authz.requireDomainManagement(actor, organizationId, domainId);
    const { apiToken } = parse(domainDnsTokenInputSchema, input);
    const domain = await this.load(organizationId, domainId);
    await this.domainService.assertNameAvailable(domain.name, domain.id);
    if ((await this.linkedCloudflare(domain)).length) throw new ValidationError("Cloudflare manages the mail records for this domain");
    let zone: { id: string; name: string } | undefined;
    try {
      zone = await this.findCloudflareZone(domain.name, apiToken);
    } catch (error) {
      if ((error instanceof CloudflareApiError && error.isPermissionError) || error instanceof ValidationError) {
        return { ok: false as const, problem: "invalidToken" as const };
      }
      return { ok: false as const, problem: "vendor" as const, message: vendorMessage(error, [apiToken]) };
    }
    if (!zone) return { ok: false as const, problem: "zoneNotFound" as const };
    await this.db.update(domains).set({
      dnsCredentials: { encrypted: this.encryptToken(organizationId, domain.id, apiToken) },
      cloudflareZoneId: zone.id, updatedAt: new Date(),
    }).where(this.scope(organizationId, domainId));
    return { ok: true as const, view: await this.view(actor, organizationId, domainId) };
  }

  async disconnectDns(actor: ActorContext, organizationId: string, domainId: string): Promise<DomainSetupView> {
    await this.authz.requireDomainManagement(actor, organizationId, domainId);
    const domain = await this.load(organizationId, domainId);
    await this.domainService.assertNameAvailable(domain.name, domain.id);
    await this.db.update(domains).set({ dnsCredentials: null, updatedAt: new Date() }).where(this.scope(organizationId, domainId));
    return this.view(actor, organizationId, domainId);
  }

  /** Cloudflare mail provisioning and DNS-only edits use separate credentials and approvals. */
  async autoConfigure(actor: ActorContext, organizationId: string, domainId: string, input: unknown) {
    await this.authz.requireDomainManagement(actor, organizationId, domainId);
    const parsed = parse(domainAutoConfigureInputSchema, input);
    const domain = await this.load(organizationId, domainId);
    const { view, mail, zoneOwnership } = await this.compute(organizationId, domain, false, { actor });
    if (view.manual) throw new ValidationError("Automatic configuration is disabled for this domain");
    if (zoneOwnership !== undefined) {
      if (parsed.confirmationToken || parsed.expiresAt || !zoneOwnership) return { status: "changed" as const, view };
      return this.provisionMail(actor, domain, view, mail, parsed.confirmPlus);
    }
    if (parsed.confirmPlus || (parsed.confirmationToken && !parsed.expiresAt)) return { status: "changed" as const, view };
    const writable = view.records.filter((record) => !record.optional);
    if (!writable.some((record) => record.state !== "ok")) {
      if (parsed.confirmationToken) return { status: "changed" as const, view };
      return { status: "done" as const, applied: 0, view: await this.check(actor, organizationId, domainId) };
    }
    const access = await this.dnsAccess(domain);
    if (!access) throw new ValidationError("Connect Cloudflare to add the records automatically");
    const { apiToken, service } = access;
    let zone: { id: string; name: string } | null;
    try {
      zone = await service.findZone(domain.name);
    } catch (error) {
      throw new ValidationError(vendorMessage(error, [apiToken]));
    }
    if (!zone) return { status: "zoneNotFound" as const, view };
    // The DNS diff reconciles entire MX sets at each name, including hosts already present.
    const desired = writable.map((record) => ({
      type: record.type, name: record.name, content: record.value, ...(record.type === "MX" ? { priority: record.priority ?? 10 } : {}),
    }));
    const preview = await service.preview(zone.id, desired);
    if (parsed.confirmationToken && !preview.requiresConfirmation) return { status: "changed" as const, view };
    if (preview.requiresConfirmation && !parsed.confirmationToken) {
      return { status: "needsConfirmation" as const, view, changes: preview.changes,
        confirmationToken: preview.confirmationToken!, expiresAt: preview.expiresAt };
    }
    let applied: number;
    await this.authz.requireDomainManagement(actor, organizationId, domainId);
    await this.domainService.assertNameAvailable(domain.name, domain.id);
    const current = await this.load(organizationId, domainId);
    if (current.receiveProviderId !== domain.receiveProviderId || current.sendProviderId !== domain.sendProviderId) {
      throw new ConflictError("Domain providers changed during setup");
    }
    try {
      ({ applied } = await service.apply({ ...preview, expiresAt: parsed.expiresAt ?? preview.expiresAt }, parsed.confirmationToken));
    } catch (error) {
      if (error instanceof ConflictError) return { status: "changed" as const, view };
      throw new ValidationError(vendorMessage(error, [apiToken]));
    }
    if (domain.cloudflareZoneId !== zone.id) {
      await this.db.update(domains).set({ cloudflareZoneId: zone.id, updatedAt: new Date() }).where(this.scope(organizationId, domainId));
    }
    return { status: "applied" as const, applied, providerAdjusted: false, provisionedRecords: [] as CloudflareDnsEntry[],
      view: await this.check(actor, organizationId, domainId) };
  }

  private async provisionMail(actor: ActorContext, domain: DomainRow, view: DomainSetupView, mail: MailPlan,
    confirmPlus?: DomainSetupView["plusApproval"]) {
    const { organizationId, id, name } = domain;
    const current = await this.load(organizationId, id);
    await this.authz.requireDomainManagement(actor, organizationId, id);
    await this.domainService.assertNameAvailable(name, id);
    if (current.receiveProviderId !== domain.receiveProviderId || current.sendProviderId !== domain.sendProviderId
      || mail.blocked) return { status: "changed" as const, view };
    const provisionedRecords: CloudflareDnsEntry[] = [];
    let providerAdjusted = false;
    let needsReview = false;
    let active = view.services.receiving;
    try {
      if (confirmPlus) {
        if (!mail.plus || actor.domainIds || mail.plus.providerId !== confirmPlus.providerId || mail.plus.zoneId !== confirmPlus.zoneId) {
          return { status: "changed" as const, view };
        }
        await mail.plus.client.enableSubaddressing(mail.plus.zoneId);
      } else {
        if (!mail.routing && !mail.sending) return { status: "done" as const, applied: 0, view };
        if (mail.routing) {
          const { client, plan } = mail.routing;
          await client.enableRouting(plan);
          const readback = await client.routingDns(plan.zone.id, name, plan.requiredRecords);
          provisionedRecords.push(...readback.records);
          needsReview = readback.needsReview;
          providerAdjusted = dnsRecordsDiffer(plan.requiredRecords, readback.records.map(({ ttl: _ttl, ...record }) => record));
        }
        if (mail.sending && !needsReview) {
          active = view.services.sending;
          const result = await this.provisionSending(name, mail.sending);
          provisionedRecords.push(...result.provisionedRecords);
          needsReview = result.needsReview;
          providerAdjusted ||= result.providerAdjusted;
        }
      }
    } catch (error) {
      if (!active || !(error instanceof CloudflareApiError && (error.setupReason || error.isPermissionError))) throw error;
      active.status = "action";
      active.requiresDashboard = true;
      active.reason = error.setupReason ?? (active.role === "send" ? "cloudflareSendingPermission" : "cloudflareRoutingOff");
      view.cloudflareRecords = [];
      if (!provisionedRecords.length) return { status: "changed" as const, view };
      return { status: "needsReview" as const, applied: provisionedRecords.length, providerAdjusted, provisionedRecords, view };
    }
    const checked = needsReview ? await this.view(actor, organizationId, id) : await this.check(actor, organizationId, id);
    const result = { applied: provisionedRecords.length, providerAdjusted, provisionedRecords, view: checked };
    return needsReview || checked.services.receiving?.status === "error"
      ? { status: "needsReview" as const, ...result } : { status: "applied" as const, ...result };
  }

  private async planSending(client: CloudflareSetupClient, zone: CloudflareZone, name: string, sending: ServiceLink) {
    const preview = await client.previewSending(zone.id, name);
    if (preview.errors.length) sending.previewErrors = preview.errors;
    // Missing records are the proposed additions. Foreign, conflicting and unknown errors need review.
    const blocked = preview.errors.some((code) => !["mx.missing", "spf.missing", "dkim.missing", "dmarc.missing"].includes(code));
    if (blocked || !preview.records.length) return;
    const bounce = `cf-bounce.${name}`;
    const dkim = `cf-bounce._domainkey.${name}`;
    const dmarc = `_dmarc.${name}`;
    const names = [...new Set([bounce, dkim, dmarc, ...preview.records.map((record) => record.name)])];
    const existing = new Map(await Promise.all(names.map(async (host) => [host, await client.listRecords(zone.id, host)] as const)));
    // Cloudflare assigns its own return path and DKIM selector, even if the preview used different names.
    if (existing.get(bounce)!.some((row) => row.type === "CNAME" || row.type === "MX" || isSpf(row.content))
      || existing.get(dkim)!.some((row) => row.type === "CNAME" || row.type === "TXT")
      || existing.get(dmarc)!.some((row) => row.type === "CNAME")) return;
    const reviewed: CloudflareDnsEntry[] = [];
    for (const record of preview.records) {
      const current = existing.get(record.name)!;
      if (current.some(({ type }) => type === "CNAME") || (record.type === "CNAME" && current.length)) return;
      if (record.type === "TXT" && isDmarc(record.content) && current.some((row) => isDmarc(row.content))) continue;
      if ((record.type === "MX" && current.some((row) => row.type === "MX"))
        || (isSpf(record.content) && current.some((row) => isSpf(row.content)))
        || (record.name.includes("._domainkey.") && current.some((row) => row.type === "TXT"))) return;
      reviewed.push(record);
    }
    if (reviewed.length) return { client, zone, reviewed, existing };
  }

  private async provisionSending(name: string, { client, zone, reviewed, existing }: NonNullable<MailPlan["sending"]>) {
    const bounce = `cf-bounce.${name}`;
    const dkim = `cf-bounce._domainkey.${name}`;
    const dmarc = `_dmarc.${name}`;
    // The create endpoint accepts only a name. Count additions from the created domain, never from the preview.
    const onboarded = await client.onboardSending(zone.id, name);
    const unchanged = new Set([...existing.values()].flat().map(dnsRecordKey));
    const provisionedRecords = onboarded.records.filter((record) => !unchanged.has(dnsRecordKey(record)));
    const policyExists = existing.get(dmarc)!.some((record) => isDmarc(record.content));
    let needsReview = onboarded.needsReview || !onboarded.records.length || provisionedRecords.some((record) =>
      record.name !== bounce && record.name !== dkim
      && !(record.name === dmarc && record.type === "TXT" && isDmarc(record.content) && !policyExists));
    try {
      const preserved = await Promise.all([...existing].filter(([, before]) => before.length).map(async ([host, before]) => {
        const after = await client.listRecords(zone.id, host);
        return before.every((row) => after.some((current) => dnsRecordKey(row) === dnsRecordKey(current) && row.ttl === current.ttl));
      }));
      if (preserved.includes(false)) needsReview = true;
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      needsReview = true;
    }
    return { provisionedRecords, needsReview, providerAdjusted: dnsRecordsDiffer(reviewed, provisionedRecords) };
  }

  private async saveLinks(
    actor: ActorContext, organizationId: string, domainId: string,
    links: z.infer<typeof domainLinkInputSchema>,
  ) {
    await this.db.transaction(async (tx) => {
      // Provider updates and archiving take the same lock before inspecting links.
      const [org] = await tx.select({ id: organization.id }).from(organization)
        .where(eq(organization.id, organizationId)).for("update");
      if (!org) throw new NotFoundError();
      await this.authz.requireDomainManagement(actor, organizationId, domainId, tx);
      const [row] = await tx.select().from(domains).where(this.scope(organizationId, domainId)).for("update");
      if (!row) throw new NotFoundError();
      await this.domainService.assertNameAvailable(row.name, row.id, tx);
      const { providerId } = links;
      const ids = [providerId, links.sendProviderId].filter((id): id is string => !!id);
      const providers = ids.length ? await tx.select({ id: providerConnections.id, driver: providerConnections.driver, capabilities: providerConnections.capabilities })
        .from(providerConnections).where(and(
          eq(providerConnections.organizationId, organizationId), inArray(providerConnections.id, ids),
          eq(providerConnections.enabled, true), isNull(providerConnections.archivedAt),
        )) : [];
      const capabilities = providers.find(({ id }) => id === providerId)?.capabilities;
      const explicit = links.sendProviderId !== undefined;
      const receiveProviderId = explicit || capabilities?.receive ? providerId : null;
      const sendProviderId = links.sendProviderId === undefined ? (capabilities?.send ? providerId : null) : links.sendProviderId;
      if ((providerId && !capabilities?.receive && (explicit || !capabilities?.send))
        || (sendProviderId && !providers.find(({ id }) => id === sendProviderId)?.capabilities.send)) {
        throw new ValidationError("Select an enabled mail provider");
      }
      const cloudflare = providers.some((provider) => provider.driver === "cloudflare");
      if (cloudflare && links.manual) throw new ValidationError("Cloudflare domains are set up automatically");
      const [ownership] = await tx.select({ id: domainDnsRecords.id }).from(domainDnsRecords).where(ownershipRecord(row));
      if (cloudflare && ownership) await tx.delete(domainDnsRecords).where(ownershipRecord(row));
      if (!cloudflare && !ownership) await this.domainService.createOwnershipRecord(tx, row);
      const unchanged = row.receiveProviderId === receiveProviderId && row.sendProviderId === sendProviderId;
      const manual = !cloudflare && (links.manual ?? (unchanged && row.setupDetails.manual === true));
      const reset = !unchanged || manual !== (row.setupDetails.manual === true);
      await tx.update(domains).set({
        receiveProviderId, sendProviderId,
        status: (cloudflare && !unchanged) || (!cloudflare && !ownership) ? "pending" : undefined,
        setupDetails: reset ? {
          manual, setupReady: false, inboundTestSince: new Date().toISOString(),
          ...(receiveProviderId && row.setupDetails.cloudflareAllProvider === receiveProviderId ? { cloudflareAllProvider: receiveProviderId } : {}),
          ...(receiveProviderId && row.setupDetails.cloudflareAddressProvider === receiveProviderId ? { cloudflareAddressProvider: receiveProviderId } : {}),
        } : undefined,
        updatedAt: new Date(),
      }).where(this.scope(organizationId, domainId));
    });
  }

  // ---- computation -------------------------------------------------------

  private async compute(organizationId: string, domain: DomainRow, prepare: boolean, options: SetupCheck): Promise<{ view: DomainSetupView; zoneOwnership?: boolean; legacyProof: boolean; mail: MailPlan }> {
    let { routing } = options;
    const mail: MailPlan = {};
    const name = domain.name;
    await this.domainService.assertNameAvailable(name, domain.id);
    const live = this.lookups();
    const [nameservers, apexMx, connections, ownership] = await Promise.all([
      lookupNameservers(this.dns, name),
      live.mx(name),
      this.connections(organizationId),
      this.db.select().from(domainDnsRecords).where(ownershipRecord(domain)),
    ]);
    const receiving = connections.find(({ id }) => id === domain.receiveProviderId);
    const sending = connections.find(({ id }) => id === domain.sendProviderId);
    const cloudflare = receiving?.driver === "cloudflare" || sending?.driver === "cloudflare";
    let zoneOwnership = cloudflare ? false : undefined;
    const manual = !cloudflare && domain.setupDetails.manual === true;
    if (manual) {
      prepare = false;
      routing = undefined;
    }
    const dnsHost = detectDnsHost(nameservers);
    const mailHost = detectMailHost(apexMx.map(({ exchange }) => exchange).filter((exchange) => clean(exchange) !== ""));

    const planned: PlannedRecord[] = [];
    const add = (record: (typeof planned)[number]) => {
      const key = `${record.type}:${record.name}:${record.value.toLowerCase()}`;
      if (!planned.some((existing) => `${existing.type}:${existing.name}:${existing.value.toLowerCase()}` === key)) planned.push(record);
    };
    if (!cloudflare && ownership[0]) add({
      purpose: "ownership", group: "verification", provider: null, type: "TXT", name: ownership[0].name, value: ownership[0].value, optional: false,
    });

    const services: DomainSetupView["services"] = { receiving: null, sending: null };
    const native: NativeSetting[] = [];
    const updates: Array<() => Promise<void>> = [];

    for (const [role, connection] of [["receive", receiving], ["send", sending]] as const) {
      if (!connection) continue;
      const link: ServiceLink = { role, id: connection.id, name: connection.name, driver: connection.driver, status: "ready" };
      if (connection.driver === "cloudflare") {
        for (const key of cloudflareKeys[role]) {
          native.push({ key, role, provider: "cloudflare", state: "unknown", dashboardUrl: cloudflareDashboard[key === "dmarc" ? "dns" : role] });
        }
      }
      let secrets: string[] = [];
      const fail = (error: unknown) => {
        const reason = error instanceof CloudflareApiError ? error.setupReason
          : error instanceof ProviderError && error.responseCode === "cloudflareRuleLimit" ? "cloudflareRuleLimit" : undefined;
        if (role === "send" && error instanceof CloudflareApiError && error.isPermissionError) {
          link.status = "action";
          link.reason = "cloudflareSendingPermission";
        } else if (reason) {
          link.status = "action";
          link.reason = reason;
          link.requiresDashboard = true;
        } else {
          link.status = "error";
          link.reason = "vendorError";
          link.message = vendorMessage(error, secrets);
        }
      };
      try {
        if (!connection.enabled) throw new ValidationError("This provider is disabled");
        const { fields, workerIssue } = connection.driver === "cloudflare" && role === "send"
          ? await this.providers.readConnectionSettings(organizationId, connection.id)
          : await this.providers.getRuntimeConnection(organizationId, connection.id, role);
        secrets = connectionSecrets(connection.driver, fields);
        const zone = connection.driver === "cloudflare" && fields.apiToken && fields.accountId
          ? await this.findCloudflareZone(name, fields.apiToken, fields.accountId) : undefined;
        if (zone) zoneOwnership = true;
        const resendWanted = { sending: sending?.id === connection.id, receiving: receiving?.id === connection.id };
        const group = role === "receive" ? "receiving" : "sending";
        await this.planService(fields, domain, connection, link, (record) => add({ ...record, group }), {
          live, native, prepare, resendWanted, routing, mail, manual, zone,
          defer: (update) => updates.push(() => update().catch(fail)),
          prepareNative: prepare && (options.prepareNative ?? !!options.actor),
          restricted: !!options.actor?.domainIds,
          selectedAddresses: domain.setupDetails.cloudflareAddressProvider === connection.id,
        });
        if (role === "receive" && workerIssue) {
          link.status = "action";
          link.workerIssue = workerIssue;
          link.requiresDashboard = true;
        }
      } catch (error) {
        fail(error);
      }
      if (role === "receive" && connection.driver === "cloudflare" && this.options.publicOrigin) {
        const row = native.find(item => item.key === "webhookEndpoint")!;
        let result: Awaited<ReturnType<typeof probeWebhookEndpoint>>;
        try {
          const endpoint = providerWebhookUrl(await this.options.publicOrigin(), connection.id);
          row.host = new URL(endpoint).hostname;
          result = await probeWebhookEndpoint(endpoint, this.options.fetch);
        } catch {
          // Origin lookup or URL construction can fail before the request starts.
          result = "unreachable";
        }
        if (result === "reachable") row.state = "ok";
        else {
          row.state = "action";
          row.issue = result;
          if (link.status === "ready") link.status = "action";
        }
      }
      services[role === "receive" ? "receiving" : "sending"] = link;
    }

    if (sending && sending.driver !== "cloudflare") {
      const existing = (await live.txt(`_dmarc.${name}`)).filter(isDmarc);
      add({ purpose: "dmarc", group: "sending", provider: null, type: "TXT", name: `_dmarc.${name}`, value: existing[0] ?? dmarcBaseline, optional: true });
    }

    const records = await Promise.all(planned.map((record) => this.evaluate(record, name, live, planned)));
    const ownershipLive = zoneOwnership ?? records.some((record) => record.purpose === "ownership" && record.state === "ok");
    const automation = manual || cloudflare ? null : this.automationFor(domain, dnsHost);
    // Check both lanes before changing routing rules or Email Sending settings.
    const blocked = () => [services.receiving, services.sending].some((link) =>
      link?.driver === "cloudflare" && (link.requiresDashboard || link.status === "error"));
    for (const update of updates) {
      if (blocked()) break;
      await update();
    }
    // A successful read alone cannot establish that a failed write was repaired.
    if (!prepare && domain.setupDetails.cloudflareAddressRetry && services.receiving?.status === "ready") {
      const limit = domain.setupDetails.cloudflareAddressRetry === "cloudflareRuleLimit";
      services.receiving.status = limit ? "action" : "error";
      services.receiving.reason = limit ? "cloudflareRuleLimit" : "vendorError";
      const rules = native.find(row => row.key === "addressRules");
      if (rules) Object.assign(rules, { state: "action", fix: "dashboard" });
    }
    mail.blocked = blocked();
    const routingRecords = mail.routing?.plan.requiredRecords.map(({ confirmed: _confirmed, ...record }) => record) ?? [];
    const cloudflareRecords = mail.blocked ? [] : [...routingRecords, ...(mail.sending?.reviewed ?? [])];
    const plusApproval = mail.blocked ? undefined : mail.plus && { providerId: mail.plus.providerId, zoneId: mail.plus.zoneId };
    if (services.receiving?.status === "ready" && !services.receiving.reason && ownershipLive
      && records.every((record) => record.group !== "receiving" || record.state === "ok")
      && domain.setupDetails.inboundVerifiedProvider !== services.receiving.id) {
      // Cloudflare's routing setup is complete before the optional end-to-end delivery test.
      if (services.receiving.driver !== "cloudflare") services.receiving.status = "pending";
      services.receiving.reason = "awaitingInboundTest";
    }
    const replacesMailHost = Boolean(mailHost && mailHost.id !== receiving?.driver
      && records.some((record) => record.purpose === "receiving" && record.type === "MX" && record.name === name && record.state === "replace"));
    const servicesReady = [services.receiving, services.sending]
      .every((service) => !service || service.status === "ready" || service.status === "info");
    const required = records.filter(record => !record.optional);
    const progress = { total: required.length, verified: required.filter(record => record.state === "ok").length };
    const ready = ownershipLive && servicesReady && progress.verified === progress.total
      && !native.some(({ key, state }) => key === "subaddressing" && state === "action")
      && Boolean(services.receiving || services.sending);
    return { mail, zoneOwnership, legacyProof: cloudflare && Boolean(ownership[0]), view: {
      domain: publicDomain(domain), native, cloudflareRecords, plusApproval, manual, dnsHost, mailHost, services, connections, records, progress, automation, replacesMailHost, ready,
    } };
  }

  private async planService(
    fields: Record<string, string>, domain: DomainRow, connection: Connection, link: ServiceLink,
    add: (record: Omit<PlannedRecord, "group">) => void,
    options: {
      zone?: CloudflareZone; live: Lookups; native: NativeSetting[]; prepare: boolean; resendWanted: { sending: boolean; receiving: boolean };
      routing?: CloudflareRouting; mail: MailPlan; selectedAddresses: boolean; manual: boolean; prepareNative: boolean;
      restricted: boolean;
      defer: (update: () => Promise<void>) => void;
    },
  ) {
    const { live, native, prepare, resendWanted, routing, mail, selectedAddresses, manual, prepareNative } = options;
    const inbound = link.role === "receive";
    const purposeFor = (type: string, name: string): SetupRecordPurpose =>
      type === "MX" && name === domain.name ? "receiving" : name.includes("._domainkey.") ? "signing" : "senderPolicy";

    switch (connection.driver) {
      case "cloudflare": {
        const { apiToken, accountId } = fields;
        const setting = (key: (typeof cloudflareKeys)[ProviderRole][number], state: NativeSetting["state"],
          value?: NativeSetting["value"], fix: NativeSetting["fix"] = "auto") => {
          const item = native.find((item) => item.key === key && item.role === link.role)!;
          item.state = state;
          item.value = value;
          item.fix = state === "action" ? fix : undefined;
        };
        if (!inbound) {
          const dmarc = (await live.txt(`_dmarc.${domain.name}`)).some(isDmarc);
          setting("dmarc", dmarc ? "ok" : "action", dmarc, "dashboard");
        }
        const { zone } = options;
        if (!zone || !apiToken || !accountId) {
          link.status = "action";
          link.reason = "cloudflareZoneInactive";
          link.requiresDashboard = true;
          return;
        }
        const client = new CloudflareSetupClient(apiToken, this.options.fetch);
        if (!inbound) {
          // Recipient eligibility is advisory. Older accounts and restricted tokens may omit it.
          const mode = await client.recipientMode(accountId).catch(() => undefined);
          if (mode) setting("recipientMode", mode === "verified_only" ? "action" : "ok", mode, "dashboard");
          const sending = await client.sendingDomain(zone.id, domain.name);
          const sendingReady = !!sending?.enabled && sending.records.some(record => record.name.includes("._domainkey."));
          setting("sendingDomain", sendingReady ? "ok" : "action", !!sending?.enabled, sending ? "dashboard" : "auto");
          if (!sending) {
            setting("dropSuppressedRecipients", "notNeeded");
            setting("previewEnabled", "notNeeded");
          } else {
            if (sending.previewEnabled !== undefined) setting("previewEnabled", "ok", sending.previewEnabled);
            if (sending.dropSuppressedRecipients !== undefined) {
              const drop = sending.dropSuppressedRecipients;
              setting("dropSuppressedRecipients", drop ? "ok" : "action", drop);
              if (!drop && prepareNative) {
                options.defer(async () => {
                  await client.enableDropSuppressed(zone.id, sending.id);
                  setting("dropSuppressedRecipients", "ok", true);
                });
              }
            }
          }
          for (const record of sending?.records ?? []) {
            if (record.name.startsWith("_dmarc.")) continue;
            const purpose = record.name === (sending?.returnPathDomain ?? `cf-bounce.${domain.name}`) && (record.type === "MX" || isSpf(record.content))
              ? "returnPath" : purposeFor(record.type, record.name);
            const value = record.type === "TXT" && record.content.startsWith('"') && record.content.endsWith('"')
              ? record.content.slice(1, -1) : record.content;
            add({ purpose, provider: "cloudflare", providerReady: sendingReady, type: record.type, name: record.name, value,
              priority: record.priority, optional: false });
          }
          if (!sendingReady) link.status = "pending";
          if (!sending) {
            mail.sending = await this.planSending(client, zone, domain.name, link);
            if (mail.sending) link.reason = "cloudflareManagesSending";
            else {
              link.status = "action";
              link.reason = "cloudflareSendingPreview";
              link.requiresDashboard = true;
              setting("sendingDomain", "action", false, "dashboard");
            }
          }
          return;
        }
        const worker = fields.workerName ?? cloudflareWorkerName(connection.id);
        const subdomain = domain.name !== zone.name;
        if (!subdomain && routing) {
          const choice = routing === "all" ? { cloudflareAllProvider: connection.id } : { cloudflareAddressProvider: connection.id };
          await this.db.update(domains).set({
            setupDetails: sql`(${domains.setupDetails} - 'cloudflareAllProvider' - 'cloudflareAddressProvider') || ${JSON.stringify(choice)}::jsonb`,
          }).where(and(this.scope(domain.organizationId, domain.id), eq(domains.receiveProviderId, connection.id)));
        }
        const plan = await client.plan(zone, worker, { domain: domain.name });
        if (plan.missingPermissions.length) throw new ValidationError("This Cloudflare token lacks the permissions needed to configure Email Routing");
        for (const record of plan.requiredRecords) {
          if (record.type !== "MX" && record.type !== "TXT") continue;
          add({ purpose: purposeFor(record.type, record.name), provider: "cloudflare", providerReady: record.confirmed, type: record.type,
            name: record.name, value: record.content, priority: record.priority, optional: false });
        }

        const catchAllConflict = () => {
          link.status = "action";
          link.reason = "cloudflareCatchAllConflict";
          link.requiresDashboard = true;
          link.canUseAddresses = !targets?.hasCatchAll;
          setting("catchAllTarget", "action", "conflict", "dashboard");
        };
        const ourCatchAll = !plan.catchAllConflict && plan.catchAll?.enabled && plan.catchAll.action === "worker" && plan.catchAll.targets.includes(worker);
        // Cloudflare evaluates named rules before forwarding unmatched mail to the catch-all.
        const targets = plan.catchAllConflict ? await this.addressesFor(domain) : undefined;
        const needsCatchAll = routing === "all" || (!routing && domain.setupDetails.cloudflareAllProvider === connection.id) || targets?.hasCatchAll;
        const addresses = subdomain || (!needsCatchAll && (plan.catchAllConflict || routing === "addresses"
          || selectedAddresses || (!ourCatchAll && plan.routesAddresses)));
        const mode = addresses ? "addresses" : ourCatchAll || needsCatchAll ? "catchAll" : undefined;
        setting("routingEnabled", plan.routingEnabled ? "ok" : "action", plan.routingEnabled, plan.dnsConflict ? "dashboard" : "auto");
        setting("routingMode", mode ? "ok" : "action", mode);
        setting("catchAllTarget", addresses ? "notNeeded" : ourCatchAll ? "ok" : "action",
          subdomain ? undefined : plan.catchAllConflict ? "conflict" : ourCatchAll ? "worker" : "off");
        setting("addressRules", addresses ? "ok" : "notNeeded", plan.addressRulesUsed ?? undefined);
        const needsPlus = addresses && domain.subaddressing;
        setting("subaddressing", !needsPlus ? "notNeeded"
          : plan.supportSubaddress === null ? "unknown" : plan.supportSubaddress ? "ok" : "action",
          plan.supportSubaddress ?? undefined, options.restricted ? "dashboard" : "auto");
        if (plan.catchAllConflict && needsCatchAll) return catchAllConflict();
        if (needsPlus && !options.restricted && plan.routingEnabled && plan.supportSubaddress === false) {
          mail.plus = { client, zoneId: zone.id, providerId: connection.id };
        }
        if (subdomain && routing === "all") {
          link.status = "action";
          link.reason = "cloudflareSubdomainLiteralOnly";
          return;
        }
        const emails = addresses ? (targets ?? await this.addressesFor(domain)).emails : [];
        if (addresses && (emails.length > cloudflareRuleLimit || requiredRuleCount(plan, emails) > cloudflareRuleLimit)) {
          setting("addressRules", "action", plan.addressRulesUsed ?? undefined, "dashboard");
          link.status = "action";
          link.reason = "cloudflareRuleLimit";
          return;
        }
        if (!plan.routingEnabled) {
          const conflict = plan.dnsConflict || (await live.mx(domain.name)).length > 0
            || (await live.txt(domain.name)).some(isSpf) || (await live.cname(domain.name)).length > 0;
          link.status = "action";
          link.reason = "cloudflareRoutingOff";
          if (conflict) {
            link.requiresDashboard = true;
            setting("routingEnabled", "action", false, "dashboard");
          } else mail.routing = { client, plan };
          return;
        }
        if (!plan.routingDnsReady) {
          link.status = "pending";
          link.requiresDashboard = true;
          setting("routingEnabled", "action", true, "dashboard");
          return;
        }
        if (!needsCatchAll && !ourCatchAll && !addresses) {
          link.status = "action";
          link.reason = "cloudflareRoutingChoice";
          return;
        }
        if (addresses) {
          if (!emails.length) link.reason = "cloudflareAwaitingAddresses";
          if (prepare) {
            options.defer(async () => {
              try {
                const { used } = await this.reconcileAddresses(domain.organizationId, domain.id);
                if (used !== undefined) setting("addressRules", "ok", used);
              } catch (error) {
                setting("addressRules", "action", plan.addressRulesUsed ?? undefined, "dashboard");
                throw error;
              }
            });
          }
        } else if (prepare) {
          options.defer(async () => {
            if (!ourCatchAll && !await client.routeCatchAll(zone.id, worker)) return catchAllConflict();
            setting("catchAllTarget", "ok", "worker");
          });
        }
        return;
      }
      case "ses": {
        const credentials = validateAwsCredentials({
          region: fields.region ?? "", accessKeyId: fields.accessKeyId, secretAccessKey: fields.secretAccessKey,
          sessionToken: fields.sessionToken,
        });
        if (inbound) {
          const mx = sesInboundMxRecord(credentials.region, domain.name);
          add({ purpose: "receiving", provider: "ses", type: "MX", name: domain.name, value: mx.value, priority: mx.priority, optional: false });
        } else {
          for (const record of sesMailFromRecords(credentials.region, `bounce.${domain.name}`)) {
            add({ ...record, purpose: "returnPath", provider: "ses", optional: false });
          }
        }
        const client = this.options.createAwsClient?.(credentials) ?? new AwsSetupClient(credentials);
        try {
          let identity: Awaited<ReturnType<AwsSetupClient["domainIdentity"]>> | null = null;
          try {
            identity = await client.domainIdentity(domain.name, prepare);
          } catch (error) {
            if (!prepare && error instanceof AwsSetupError && error.code === "NotFoundException") identity = null;
            else throw error;
          }
          if (!identity) {
            link.status = "action";
            link.reason = "sesNotAdded";
            return;
          }
          for (const record of identity.records) {
            add({ purpose: "signing", provider: "ses", type: "CNAME", name: record.name, value: record.value, optional: false });
          }
          if (!inbound && prepare) await client.ensureMailFrom(domain.name, `bounce.${domain.name}`);
          if (!identity.verified || (!inbound && (identity.mailFrom.domain !== `bounce.${domain.name}` || identity.mailFrom.status !== "SUCCESS"))) {
            link.status = "pending";
          }
          if (prepare && inbound && identity.verified && client.receivingSupported) {
            await client.activateReceiving(connection.id, domain.name, {
              topicArn: fields.inboundTopicArn!, bucket: fields.inboundBucket, objectPrefix: fields.inboundObjectPrefix,
            });
          }
          if (inbound && !client.receivingSupported) {
            link.status = "action";
            link.reason = "sesReceivingRegion";
          }
        } finally {
          client.close();
        }
        return;
      }
      case "resend": {
        const client = new ResendDomainsClient(fields.apiKey ?? "", this.options.fetch);
        let found = await client.find(domain.name);
        if (!found && prepare) found = await client.create(domain.name, resendWanted);
        if (!found) {
          link.status = "action";
          link.reason = "resendNotAdded";
          return;
        }
        const missingCapability = inbound ? !found.receiving : !found.sending;
        let updateFailed = manual && missingCapability;
        if (prepare && missingCapability) {
          try {
            found = await client.updateCapabilities(found.id, inbound ? { receiving: true } : { sending: true });
          } catch {
            updateFailed = true;
          }
        }
        for (const record of found.records) {
          const purpose = purposeFor(record.type, record.name);
          if (inbound !== (purpose === "receiving")) continue;
          add({ purpose, provider: "resend", type: record.type, name: record.name, value: record.value, priority: record.priority, optional: false });
        }
        if (prepare && found.status !== "verified") await client.verify(found.id).catch(() => {});
        if (inbound && updateFailed) {
          link.status = "action";
          link.reason = "resendReceivingOff";
        } else if (!inbound && updateFailed) {
          link.status = "action";
          link.reason = "resendSendingOff";
        } else if ((inbound ? !found.receiving : !found.sending) || found.status !== "verified"
          || found.records.some((record) => record.status && record.status !== "verified"
            && inbound === (purposeFor(record.type, record.name) === "receiving"))) {
          link.status = "pending";
        }
        return;
      }
    }
  }

  private async addressesFor(domain: DomainRow, db: Pick<Db, "select"> = this.db) {
    const [addresses, aliases] = await Promise.all([
      db.select({ email: inboxes.email, isCatchAll: inboxes.isCatchAll }).from(inboxes).where(and(
        eq(inboxes.organizationId, domain.organizationId), eq(inboxes.domainId, domain.id), eq(inboxes.active, true),
      )),
      db.select({ email: inboxAliases.email }).from(inboxAliases).innerJoin(inboxes, and(
        eq(inboxes.organizationId, inboxAliases.organizationId), eq(inboxes.id, inboxAliases.inboxId), eq(inboxes.active, true),
      )).where(and(
        eq(inboxAliases.organizationId, domain.organizationId), eq(inboxAliases.domainId, domain.id), eq(inboxAliases.active, true),
      )),
    ]);
    return {
      emails: [...new Set([...addresses, ...aliases].map(({ email }) => email.toLowerCase()))],
      hasCatchAll: addresses.some(({ isCatchAll }) => isCatchAll),
    };
  }

  private async evaluate({ providerReady, ...record }: PlannedRecord, domain: string, live: Lookups,
    planned: { type: string; name: string; value: string }[],
  ): Promise<SetupRecord> {
    const base = { ...record, host: hostLabel(record.name, domain), id: `${record.type}:${record.name}:${record.value}` };
    if (providerReady !== undefined) return { ...base, state: providerReady ? "ok" : "missing", current: [] };
    if (record.type === "MX") {
      const current = (await live.mx(record.name)).map(({ exchange, priority }) => ({ exchange: clean(exchange), priority }));
      const listed = current.map(({ exchange, priority }) => `${priority} ${exchange || "."}`);
      if (record.name === domain && current.some(({ exchange }) => exchange === "")) {
        return { ...base, state: "replace", current: listed };
      }
      if (matchesDnsRecord(record, { mx: current })) {
        // Mail goes to the lowest priority value, so other hosts at or in front of ours still have to go.
        const wantedHosts = planned.filter((item) => item.type === "MX" && item.name === record.name).map((item) => clean(item.value));
        const blocking = current.some(({ exchange, priority }) => !wantedHosts.includes(exchange) && priority <= (record.priority ?? 10));
        return { ...base, state: blocking ? "replace" : "ok", current: listed };
      }
      return { ...base, state: current.length ? "replace" : "missing", current: listed };
    }
    if (record.type === "CNAME") {
      const current = (await live.cname(record.name)).map(clean);
      if (matchesDnsRecord(record, { cname: current })) return { ...base, state: "ok", current };
      return { ...base, state: current.length ? "update" : "missing", current };
    }
    const values = await live.txt(record.name);
    const ok = matchesDnsRecord(record, { txt: values });
    if (isSpf(record.value)) {
      const spf = values.filter(isSpf);
      if (ok) return { ...base, state: "ok", current: spf };
      if (spf.length === 1) {
        const merged = mergeSpfMechanisms(spf[0]!, record.value);
        return merged === unquote(spf[0]!) ? { ...base, value: unquote(spf[0]!), state: "ok", current: spf }
          : { ...base, value: merged, state: "update", current: spf };
      }
      if (spf.length > 1) return { ...base, value: mergeSpfMechanisms(spf[0]!, record.value), state: "update", current: spf };
      return { ...base, state: "missing", current: [] };
    }
    if (record.purpose === "dmarc") {
      const dmarc = values.filter(isDmarc);
      return { ...base, state: dmarc.length ? "ok" : "missing", current: dmarc };
    }
    return { ...base, state: ok ? "ok" : "missing", current: [] };
  }

  private automationFor(domain: DomainRow, dnsHost: DnsHost | null): DomainAutomation | null {
    if (!domain.dnsCredentials && dnsHost?.id !== "cloudflare") return null;
    return { provider: "cloudflare", state: domain.dnsCredentials ? "ready" : "needsToken", tokenUrl: cloudflareDnsTokenTemplateUrl() };
  }

  /** DNS-only access never borrows a connected mail account's token. */
  async cloudflareDns(domain: DomainRow): Promise<CloudflareDnsService | null> {
    return (await this.dnsAccess(domain))?.service ?? null;
  }

  private async dnsAccess(domain: DomainRow) {
    if (!domain.dnsCredentials || (await this.linkedCloudflare(domain)).length) return null;
    const apiToken = this.decryptToken(domain.organizationId, domain.id, domain.dnsCredentials.encrypted);
    const service = new CloudflareDnsService({ apiToken, confirmationSecret: this.options.confirmationSecret, fetch: this.options.fetch });
    return { apiToken, service };
  }

  private async linkedCloudflare(domain: DomainRow) {
    return (await this.connections(domain.organizationId)).filter(({ id, driver }) =>
      driver === "cloudflare" && (id === domain.receiveProviderId || id === domain.sendProviderId));
  }

  async zoneOwnership(domain: DomainRow) {
    const linked = await this.linkedCloudflare(domain);
    for (const connection of linked) {
      if (!connection.enabled) continue;
      try {
        const { fields } = await this.providers.readConnectionSettings(domain.organizationId, connection.id);
        if (fields.apiToken && fields.accountId && await this.findCloudflareZone(domain.name, fields.apiToken, fields.accountId)) return true;
      } catch (error) {
        if (!(error instanceof ProviderError || error instanceof AppError)) throw error;
      }
    }
    return linked.length ? false : undefined;
  }

  private async findCloudflareZone(domain: string, token: string, accountId?: string) {
    const zones = await new CloudflareSetupClient(token, this.options.fetch).listZones();
    return matchingCloudflareZone(zones, domain, accountId);
  }

  // ---- persistence & helpers --------------------------------------------

  /** Stores the planned records so verification and the API report the same requirements the UI shows. */
  private async saveRecords(tx: Pick<Db, "delete" | "insert">, view: DomainSetupView) {
    const { id: domainId } = view.domain;
    await tx.delete(domainDnsRecords).where(and(
      eq(domainDnsRecords.domainId, domainId), sql`${domainDnsRecords.details}->>'source' = 'setup'`,
    ));
    const rows = view.records.filter((record) => record.purpose !== "ownership").map((record) => ({
      domainId, type: record.type, name: record.name, value: record.value,
      status: record.state === "ok" ? "verified" as const : "failed" as const,
      details: { source: "setup", purpose: record.purpose, provider: record.provider,
        ...(record.type === "MX" ? { priority: record.priority ?? 10 } : {}) },
    }));
    if (rows.length) await tx.insert(domainDnsRecords).values(rows).onConflictDoNothing();
  }

  private lookups() {
    const cache = new Map<string, Promise<unknown>>();
    const cached = <T>(key: string, run: () => Promise<T>): Promise<T> => {
      if (!cache.has(key)) cache.set(key, run().catch(() => [] as unknown as T));
      return cache.get(key) as Promise<T>;
    };
    return {
      txt: (name: string) => cached(`txt:${name}`, async () => joinTxtAnswers(await this.dns.resolveTxt(name))),
      mx: (name: string) => cached(`mx:${name}`, () => this.dns.resolveMx(name)),
      cname: (name: string) => cached(`cname:${name}`, () => this.dns.resolveCname(name)),
    };
  }

  private async connections(organizationId: string): Promise<Connection[]> {
    const rows = await this.db.select({
      id: providerConnections.id, name: providerConnections.name, driver: providerConnections.driver,
      enabled: providerConnections.enabled, capabilities: providerConnections.capabilities,
    }).from(providerConnections)
      .where(and(eq(providerConnections.organizationId, organizationId), isNull(providerConnections.archivedAt)))
      .orderBy(providerConnections.name, providerConnections.id);
    return rows.map((row) => ({
      ...row, driver: providerDriverSchema.parse(row.driver),
      capabilities: providerCapabilitiesSchema.parse({ receive: false, send: false, deliveryEvents: false, ...row.capabilities }),
    }));
  }

  private encryptToken(organizationId: string, domainId: string, token: string) {
    return encryptSecret(JSON.stringify({ organizationId, domainId, provider: "cloudflare", token: token.trim() }), this.options.encryptionKey);
  }

  private decryptToken(organizationId: string, domainId: string, encrypted: string): string {
    const stored = z.object({ organizationId: z.string(), domainId: z.string(), provider: z.literal("cloudflare"), token: z.string() })
      .parse(JSON.parse(decryptSecret(encrypted, this.options.encryptionKey)));
    if (stored.organizationId !== organizationId || stored.domainId !== domainId) throw new Error("Invalid DNS credential binding");
    return stored.token;
  }

  private async organizationForDomain(actor: ActorContext, domainId: string) {
    this.authz.requireScope(actor, "domains:manage");
    if (!actor.userId) throw new NotFoundError();
    const [row] = await this.db.select({ id: domains.organizationId }).from(domains).innerJoin(member, and(
      eq(member.organizationId, domains.organizationId), eq(member.userId, actor.userId),
    )).where(eq(domains.id, domainId));
    if (!row) throw new NotFoundError();
    return row.id;
  }

  private scope(organizationId: string, domainId: string) {
    return and(eq(domains.organizationId, organizationId), eq(domains.id, domainId));
  }

  private async load(organizationId: string, domainId: string): Promise<DomainRow> {
    const [row] = await this.db.select().from(domains).where(this.scope(organizationId, domainId));
    if (!row) throw new NotFoundError();
    return row;
  }
}
