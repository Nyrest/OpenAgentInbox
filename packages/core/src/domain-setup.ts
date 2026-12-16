import { createHmac, timingSafeEqual } from "node:crypto";
import { decryptSecret, inboxes, inboxAliases, domainDnsRecords, domains, encryptSecret, member, organization, providerConnections, type Db } from "@openagentinbox/db";
import {
  AwsSetupClient, AwsSetupError, CloudflareApiError, CloudflareDnsService, CloudflareSetupClient, cloudflareTokenTemplateUrl, cloudflareWorkerName, createLiveDnsResolver,
  cloudflareRuleLimit, detectDnsHost, detectMailHost, lookupNameservers, matchingCloudflareZone, ProviderError, requiredRuleCount, ResendDomainsClient, sesInboundMxRecord, sesMailFromRecords, validateAwsCredentials,
  type AwsCredentials, type CloudflareDnsChange, type CloudflareDnsEntry, type DnsHost, type LiveDnsResolver, type MailHost, type ProviderDriver, type ProviderFetch,
} from "@openagentinbox/providers";
import { AppError, ConflictError, NotFoundError, providerCapabilitiesSchema, providerDriverSchema, ValidationError, type ActorContext } from "@openagentinbox/shared";
import { and, eq, exists, gte, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import { domainRestriction, type AuthzService } from "./authz";
import { DomainDnsUnavailableError, publicDomain, type DomainService, type PublicDomain } from "./domain-service";
import { NotificationService } from "./notification-service";
import type { ProviderService } from "./provider-service";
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
  | "awaitingInboundTest" | "manualRoutingCheck"
  | "sesNotAdded" | "sesReceivingRegion" | "vendorError";
type RoutingApproval = { zoneId: string; nativeRecords?: SetupRecord[] };
type CloudflareRouting = "all" | "addresses";
type SetupCheck = {
  actor?: ActorContext;
  routing?: CloudflareRouting;
  enableRouting?: RoutingApproval;
  enableSubaddressing?: { zoneId: string; expiresAt: string };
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
  previewErrors?: string[];
  message?: string;
  requiresDashboard?: boolean;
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
  value?: string | boolean | number;
  fix?: "auto" | "dashboard";
  dashboardUrl?: string;
};
const cloudflareKeys = {
  receive: ["routingEnabled", "routingMode", "catchAllTarget", "addressRules", "subaddressing"],
  send: ["sendingDomain", "dropSuppressedRecipients", "previewEnabled", "dmarc", "recipientMode"],
} as const;
const cloudflareDashboard = {
  receive: "https://dash.cloudflare.com/?to=/:account/email-service/routing",
  send: "https://dash.cloudflare.com/?to=/:account/email-service/sending",
  dns: "https://dash.cloudflare.com/?to=/:account/:zone/dns/records",
};

export type DomainSetupView = {
  domain: PublicDomain;
  native: NativeSetting[];
  manual?: boolean;
  dnsHost: DnsHost | null;
  mailHost: MailHost | null;
  services: { receiving: ServiceLink | null; sending: ServiceLink | null };
  connections: Connection[];
  records: SetupRecord[];
  automation: DomainAutomation | null;
  /** Following the plan moves incoming mail away from the mail service the domain uses today. */
  replacesMailHost: boolean;
  ready: boolean;
};
export type DomainSetupOptions = {
  /** Secret that signs DNS change previews so only the reviewed changes can be applied. */
  confirmationSecret: string;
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
type PlannedRecord = Omit<SetupRecord, "state" | "current" | "host" | "id">;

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
const clean = (value: string) => value.trim().toLowerCase().replace(/\.$/, "");
const unquote = (value: string) => value.trim().replace(/^"|"$/g, "");
const isSpf = (value: string) => /^v=spf1(?:\s|$)/i.test(unquote(value));
const isDmarc = (value: string) => /^v=DMARC1(?:\s*;|\s*$)/i.test(unquote(value));
const compact = (value: string) => unquote(value).replace(/\s+/g, "").replace(/;+$/, "").toLowerCase();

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
        setupReady: sql<boolean>`bool_or(${domainDnsRecords.details}->>'setupReady' = 'true'
          and (${domains.receiveProviderId} is null or ${domainDnsRecords.details}->>'inboundVerifiedProvider' = ${domains.receiveProviderId}))`,
        total: sql<number>`count(*)::int`,
        verified: sql<number>`count(*) filter (where ${domainDnsRecords.status} = 'verified')::int`,
      }).from(domainDnsRecords).innerJoin(domains, eq(domains.id, domainDnsRecords.domainId))
        .where(and(visible, requiredSetupRecord))
        .groupBy(domainDnsRecords.domainId),
    ]);
    const byId = new Map(connections.map((connection) => [connection.id, connection]));
    const countBy = new Map(counts.map((row) => [row.domainId, row]));
    return rows.map((row) => {
      const receiving = row.receiveProviderId ? byId.get(row.receiveProviderId) : undefined;
      const sending = row.sendProviderId ? byId.get(row.sendProviderId) : undefined;
      const count = countBy.get(row.id);
      return {
        ...publicDomain(row),
        setupReady: row.status === "verified" && count?.setupReady === true && count.verified === count.total,
        receiving: receiving ? { id: receiving.id, name: receiving.name, driver: receiving.driver } : null,
        sending: sending ? { id: sending.id, name: sending.name, driver: sending.driver } : null,
        records: { total: count?.total ?? 0, verified: count?.verified ?? 0 },
      };
    });
  }

  /** Reads the current state without changing anything at vendors or in DNS. */
  async view(actor: ActorContext, organizationId: string, domainId: string): Promise<DomainSetupView> {
    await this.authz.requireDomainManagement(actor, organizationId, domainId);
    return this.compute(organizationId, await this.load(organizationId, domainId), false, { actor });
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

  /** Trusted entry point for inbox changes and background checks. */
  async syncCloudflareAddresses(organizationId: string, domainId: string): Promise<void> {
    let domain: DomainRow | undefined;
    try {
      domain = await this.load(organizationId, domainId);
      const [ownership] = await this.db.select({ details: domainDnsRecords.details }).from(domainDnsRecords).where(ownershipRecord(domain));
      if (ownership?.details.manual === true) return;
      const previousRetry = ownership?.details.cloudflareAddressRetry;
      await this.syncAddressRules(domain, ownership?.details.cloudflareAddressProvider);
      if (typeof previousRetry === "string") {
        // A concurrent failure may have recorded another retry while this attempt was running.
        await this.db.update(domainDnsRecords).set({ details: sql`${domainDnsRecords.details} - 'cloudflareAddressRetry'` })
          .where(and(ownershipRecord(domain), sql`${domainDnsRecords.details}->>'cloudflareAddressRetry' = ${previousRetry}`));
      }
    } catch (error) {
      if (error instanceof NotFoundError) return;
      console.warn(JSON.stringify({ event: "domain.cloudflare_address_sync_failed", organizationId, domainId }));
      if (domain) {
        try {
          await this.db.update(domainDnsRecords).set({
            details: sql`${domainDnsRecords.details} || ${JSON.stringify({ cloudflareAddressRetry: crypto.randomUUID() })}::jsonb`,
          }).where(ownershipRecord(domain));
        } catch {
          console.warn(JSON.stringify({ event: "domain.cloudflare_address_retry_failed", organizationId, domainId }));
        }
      }
    }
  }

  private async syncAddressRules(domain: DomainRow, addressProvider: unknown) {
    if (!domain.receiveProviderId) return;
    const connection = await this.providers.readConnectionSettings(domain.organizationId, domain.receiveProviderId).catch((error: unknown) => {
      if (error instanceof NotFoundError) return null;
      throw error;
    });
    if (!connection) return;
    const { id, driver, enabled, capabilities, fields } = connection;
    const { apiToken, accountId } = fields;
    if (driver !== "cloudflare" || !enabled || !capabilities.receive || !apiToken || !accountId) return;
    const emails = await this.addressesFor(domain);
    if (!emails.length || emails.length > cloudflareRuleLimit) return;
    const client = new CloudflareSetupClient(apiToken, this.options.fetch);
    const zone = matchingCloudflareZone(await client.listZones(), domain.name, accountId);
    if (!zone) return;
    const worker = fields.workerName ?? cloudflareWorkerName(id);
    if (domain.name === zone.name && addressProvider !== id) {
      const plan = await client.plan(zone, worker, { domain: domain.name });
      if (!plan.routesAddresses || (plan.catchAll?.enabled && plan.catchAll.action === "worker" && plan.catchAll.targets.includes(worker))) return;
    }
    try {
      await client.routeAddresses(zone.id, worker, emails);
    } catch (error) {
      // The setup view reports exhausted capacity. Retrying the same addresses cannot free rules.
      if (!(error instanceof ProviderError && error.responseCode === "cloudflareRuleLimit")) throw error;
    }
  }

  async recheckPending(limit = 50): Promise<{ checked: number; becameReady: string[] }> {
    const requiredPending = this.db.select({ id: domainDnsRecords.id }).from(domainDnsRecords).where(and(
      eq(domainDnsRecords.domainId, domains.id), requiredSetupRecord,
      or(ne(domainDnsRecords.status, "verified"), sql`${domainDnsRecords.details}->>'setupReady' = 'false'`),
    ));
    const addressRetry = this.db.select({ id: domainDnsRecords.id }).from(domainDnsRecords).where(and(
      eq(domainDnsRecords.domainId, domains.id), sql`${domainDnsRecords.details} ? 'cloudflareAddressRetry'`,
    ));
    const rows = await this.db.select().from(domains).where(and(
      or(exists(addressRetry), and(
        or(isNotNull(domains.receiveProviderId), isNotNull(domains.sendProviderId)),
        or(ne(domains.status, "verified"), exists(requiredPending)),
        gte(domains.createdAt, new Date(Date.now() - 14 * 24 * 60 * 60_000)),
      )),
    )).orderBy(sql`${domains.setupCheckedAt} ASC NULLS FIRST`, domains.createdAt, domains.id).limit(limit);
    const becameReady: string[] = [];
    for (const row of rows) {
      await this.syncCloudflareAddresses(row.organizationId, row.id);
      try {
        const { transitioned } = await this.checkDomain(row.organizationId, row, { notify: true });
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
    // Record attempts independently of DNS availability and the later verification transaction.
    await this.db.update(domains).set({ setupCheckedAt: sql`now()` }).where(this.scope(organizationId, domain.id));
    const prepared = await this.compute(organizationId, domain, true, options);
    await this.saveRecords(prepared);
    let transitioned = false;
    try {
      const { dnsRecords: _records, observedMx: _mx, ...verified } = await this.domainService.verifyForSetup(
        organizationId, domain.id, options.actor, async (tx, verified) => {
          if (domain.receiveProviderId !== verified.receiveProviderId || domain.sendProviderId !== verified.sendProviderId) {
            throw new ConflictError("Domain providers changed during setup");
          }
          prepared.ready &&= verified.status === "verified";
          const ownership = ownershipRecord(domain);
          // Persist vendor readiness separately from DNS/ownership status so polling continues after DNS propagates.
          const [previous] = await tx.select({ details: domainDnsRecords.details }).from(domainDnsRecords).where(ownership);
          transitioned = prepared.ready && previous?.details.setupReady !== true;
          await tx.update(domainDnsRecords).set({ details: sql`${domainDnsRecords.details} || ${JSON.stringify({ setupReady: prepared.ready })}::jsonb` })
            .where(ownership);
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
    return { ok: true as const, view: await this.compute(organizationId, await this.load(organizationId, domainId), false, { actor }) };
  }

  async disconnectDns(actor: ActorContext, organizationId: string, domainId: string): Promise<DomainSetupView> {
    await this.authz.requireDomainManagement(actor, organizationId, domainId);
    const domain = await this.load(organizationId, domainId);
    await this.domainService.assertNameAvailable(domain.name, domain.id);
    await this.db.update(domains).set({ dnsCredentials: null, updatedAt: new Date() }).where(this.scope(organizationId, domainId));
    return this.compute(organizationId, await this.load(organizationId, domainId), false, { actor });
  }

  /**
   * Adds the missing records through Cloudflare. MX and SPF changes are only applied with the confirmation
   * token from the preview the user reviewed; any DNS change since then requires a new review.
   */
  async autoConfigure(actor: ActorContext, organizationId: string, domainId: string, input: unknown) {
    await this.authz.requireDomainManagement(actor, organizationId, domainId);
    const parsed = parse(domainAutoConfigureInputSchema, input);
    const domain = await this.load(organizationId, domainId);
    const view = await this.compute(organizationId, domain, false, { actor });
    if (view.manual) throw new ValidationError("Automatic configuration is disabled for this domain");
    if (parsed.confirmationToken && !parsed.expiresAt) return { status: "changed" as const, view };
    if (view.services.sending?.status === "pending" && view.services.sending.reason === "cloudflareManagesSending") {
      return this.autoConfigureCloudflareSending(actor, domain, view, parsed);
    }
    const enableRouting = view.services.receiving?.reason === "cloudflareRoutingOff"
      && !view.services.receiving.requiresDashboard
      && view.records.some((record) => record.provider === "cloudflare" && record.group === "receiving");
    // Already provisioned Email Service records are verification evidence, never DNS repair targets.
    const writable = view.records.filter((record) => !record.optional
      && (record.provider !== "cloudflare" || (enableRouting && record.group === "receiving")));
    const pending = writable.some((record) => record.state !== "ok");
    const enableSubaddressing = !actor.domainIds && domain.receiveProviderId && view.native.some((item) =>
      item.key === "subaddressing" && item.state === "action" && item.fix === "auto")
      ? { domainId, providerId: domain.receiveProviderId } : undefined;
    if (!pending && !enableRouting && !enableSubaddressing) {
      if (parsed.confirmationToken) return { status: "changed" as const, view };
      return { status: "done" as const, applied: 0, view: await this.check(actor, organizationId, domainId) };
    }

    const access = await this.cloudflareDnsAccess(domain, view.connections);
    if (!access) throw new ValidationError("Connect Cloudflare to add the records automatically");
    const { service, apiToken } = access;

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
    const preview = await service.preview(zone.id, desired, enableSubaddressing);
    if (parsed.confirmationToken && !preview.requiresConfirmation) return { status: "changed" as const, view };
    const routingRecords = writable.filter((record) => record.provider === "cloudflare");
    const routingChange = (change: CloudflareDnsChange) => change.action === "create" && routingRecords.some((record) =>
      record.type === change.after.type && record.name === change.after.name && record.value === change.after.content);
    // Email Routing creates and locks its own records. Never batch-edit a partial or conflicting set.
    const native = routingRecords.some((record) => record.type === "MX")
      && routingRecords.some((record) => isSpf(record.value))
      && routingRecords.every((record) => record.state === "missing")
      && preview.changes.filter(routingChange).length === routingRecords.length
      && !preview.changes.some((change) => change.action !== "create" && change.before.name === domain.name);
    if (enableRouting && !native && preview.changes.some((change) => {
      const item = change.action === "create" ? change.after : change.before;
      return routingRecords.some((record) => record.type === item.type && record.name === item.name);
    })) {
      view.services.receiving!.requiresDashboard = true;
      return { status: "changed" as const, view };
    }
    if (preview.requiresConfirmation && !parsed.confirmationToken) {
      return {
        status: "needsConfirmation" as const, view, changes: preview.changes.map((change) => native && routingChange(change) ? { ...change, vendorManaged: true } : change),
        enableSubaddressing: !!enableSubaddressing,
        confirmationToken: preview.confirmationToken!, expiresAt: preview.expiresAt,
      };
    }
    let applied: number;
    await this.authz.requireDomainManagement(actor, organizationId, domainId);
    await this.domainService.assertNameAvailable(domain.name, domain.id);
    try {
      ({ applied } = await service.apply({ ...preview, expiresAt: parsed.expiresAt ?? preview.expiresAt }, parsed.confirmationToken, native ? routingChange : undefined));
    } catch (error) {
      if (error instanceof ConflictError) return { status: "changed" as const, view };
      throw new ValidationError(vendorMessage(error, [apiToken]));
    }
    if (domain.cloudflareZoneId !== zone.id) {
      await this.db.update(domains).set({ cloudflareZoneId: zone.id, updatedAt: new Date() }).where(this.scope(organizationId, domainId));
    }
    const current = await this.load(organizationId, domainId);
    if (current.receiveProviderId !== domain.receiveProviderId || current.sendProviderId !== domain.sendProviderId) {
      throw new ConflictError("Domain providers changed during setup");
    }
    const { view: checked } = await this.checkDomain(organizationId, current, {
      actor, enableRouting: enableRouting ? { zoneId: zone.id, nativeRecords: native ? routingRecords : undefined } : undefined,
      enableSubaddressing: enableSubaddressing && parsed.confirmationToken && parsed.expiresAt
        ? { zoneId: zone.id, expiresAt: parsed.expiresAt } : undefined,
    });
    if (!enableRouting) {
      return { status: "applied" as const, applied, providerAdjusted: false, provisionedRecords: [] as CloudflareDnsEntry[], view: checked };
    }
    const reviewed = routingRecords.map((record) => ({
      type: record.type, name: record.name, content: record.value, priority: record.type === "MX" ? record.priority ?? 10 : undefined,
    }));
    const client = new CloudflareSetupClient(apiToken, this.options.fetch);
    const readback = await client.routingDns(zone.id, domain.name, reviewed);
    const result = {
      applied: applied + (native ? readback.records.length : 0), view: checked, provisionedRecords: readback.records,
      // Routing does not specify TTL in its requirements. Preserve the actual TTL for display.
      providerAdjusted: dnsRecordsDiffer(reviewed, readback.records.map(({ ttl: _ttl, ...record }) => record)),
    };
    return readback.needsReview || checked.services.receiving?.status === "error"
      ? { status: "needsReview" as const, ...result } : { status: "applied" as const, ...result };
  }

  private async autoConfigureCloudflareSending(
    actor: ActorContext, domain: DomainRow, view: DomainSetupView, input: z.infer<typeof domainAutoConfigureInputSchema>,
  ) {
    const { organizationId, name, id, sendProviderId } = domain;
    if (!sendProviderId) throw new NotFoundError();
    const { fields } = await this.providers.readConnectionSettings(organizationId, sendProviderId);
    const { apiToken, accountId } = fields;
    if (!apiToken || !accountId) return { status: "changed" as const, view };
    try {
      const zone = await this.findCloudflareZone(name, apiToken, accountId);
      if (!zone) return { status: "zoneNotFound" as const, view };
      const client = new CloudflareSetupClient(apiToken, this.options.fetch);
      const preview = await client.previewSending(zone.id, name);
      const sending = view.services.sending!;
      if (preview.errors.length) sending.previewErrors = preview.errors;
      // Missing records are the proposed additions. Foreign, conflicting and unknown errors need review.
      const blocked = preview.errors.some((code) => !["mx.missing", "spf.missing", "dkim.missing", "dmarc.missing"].includes(code));
      const requiresReview = () => {
        sending.requiresDashboard = true;
        sending.status = "action";
        sending.reason = "cloudflareSendingPreview";
        return { status: "changed" as const, view };
      };
      if (blocked || !preview.records.length) return requiresReview();
      const changes: CloudflareDnsChange[] = [];
      const bounce = `cf-bounce.${name}`;
      const dkim = `cf-bounce._domainkey.${name}`;
      const dmarc = `_dmarc.${name}`;
      const names = [...new Set([bounce, dkim, dmarc, ...preview.records.map((record) => record.name)])];
      const existing = new Map(await Promise.all(names.map(async (host) => [host, await client.listRecords(zone.id, host)] as const)));
      // Cloudflare assigns its own return path and DKIM selector, even if the preview used different names.
      if (existing.get(bounce)!.some((row) => row.type === "CNAME" || row.type === "MX" || isSpf(row.content))
        || existing.get(dkim)!.some((row) => row.type === "CNAME" || row.type === "TXT")
        || existing.get(dmarc)!.some((row) => row.type === "CNAME")) return requiresReview();
      const reviewed: CloudflareDnsEntry[] = [];
      for (const record of preview.records) {
        const current = existing.get(record.name)!;
        if (current.some(({ type }) => type === "CNAME") || (record.type === "CNAME" && current.length)) return requiresReview();
        if (record.type === "TXT" && isDmarc(record.content) && current.some((row) => isDmarc(row.content))) continue;
        if ((record.type === "MX" && current.some((row) => row.type === "MX"))
          || (isSpf(record.content) && current.some((row) => isSpf(row.content)))
          || (record.name.includes("._domainkey.") && current.some((row) => row.type === "TXT"))) return requiresReview();
        reviewed.push(record);
        changes.push({ action: "create", vendorManaged: true, after: record });
      }
      const ownership = view.records.find((record) => record.purpose === "ownership" && record.state !== "ok");
      const dns = new CloudflareDnsService({ apiToken, confirmationSecret: this.options.confirmationSecret, fetch: this.options.fetch });
      const proof = ownership ? await dns.preview(zone.id, [{ type: "TXT", name: ownership.name, content: ownership.value }]) : null;
      if (proof) changes.push(...proof.changes);
      const now = Date.now();
      const expiresAt = input.confirmationToken && input.expiresAt ? input.expiresAt : new Date(now + 300_000).toISOString();
      const confirmationToken = createHmac("sha256", this.options.confirmationSecret)
        .update("openagentinbox/cloudflare-sending/v1\n").update(apiToken)
        .update(JSON.stringify({ organizationId, id, sendProviderId, zoneId: zone.id, expiresAt, changes })).digest("base64url");
      if (!input.confirmationToken) return { status: "needsConfirmation" as const, view, changes, confirmationToken, expiresAt, enableSubaddressing: false };
      const supplied = Buffer.from(input.confirmationToken);
      const expected = Buffer.from(confirmationToken);
      const expiry = Date.parse(expiresAt);
      if (expiry < now || expiry > now + 300_000 || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        return { status: "changed" as const, view };
      }
      await this.authz.requireDomainManagement(actor, organizationId, id);
      await this.domainService.assertNameAvailable(name, id);
      const current = await this.load(organizationId, id);
      if (current.sendProviderId !== sendProviderId) return { status: "changed" as const, view };
      let applied = 0;
      if (proof) {
        try {
          ({ applied } = await dns.apply(proof));
        } catch (error) {
          if (error instanceof ConflictError) return { status: "changed" as const, view };
          throw new ValidationError(vendorMessage(error, [apiToken]));
        }
      }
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
      const providerAdjusted = dnsRecordsDiffer(reviewed, provisionedRecords);
      const result = {
        applied: applied + provisionedRecords.length, providerAdjusted, provisionedRecords,
        view: needsReview ? await this.view(actor, organizationId, id) : await this.check(actor, organizationId, id),
      };
      return needsReview ? { status: "needsReview" as const, ...result } : { status: "applied" as const, ...result };
    } catch (error) {
      if (error instanceof CloudflareApiError && error.setupReason) {
        view.services.sending!.status = "action";
        view.services.sending!.reason = error.setupReason;
        view.services.sending!.requiresDashboard = true;
        return { status: "changed" as const, view };
      }
      if (!(error instanceof CloudflareApiError && error.isPermissionError)) {
        if (error instanceof ProviderError) throw new ValidationError("Cloudflare couldn't configure Email Sending");
        throw error;
      }
      view.services.sending!.status = "action";
      view.services.sending!.reason = "cloudflareSendingPermission";
      return { status: "changed" as const, view };
    }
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
      const providers = ids.length ? await tx.select({ id: providerConnections.id, capabilities: providerConnections.capabilities })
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
      const [ownership] = await tx.select({ details: domainDnsRecords.details }).from(domainDnsRecords)
        .where(ownershipRecord(row)).for("update");
      const unchanged = row.receiveProviderId === receiveProviderId && row.sendProviderId === sendProviderId;
      const manual = links.manual ?? (unchanged && ownership?.details.manual === true);
      if (!unchanged || manual !== (ownership?.details.manual === true)) {
        const details = { ...ownership?.details, manual, setupReady: false, inboundTestSince: new Date().toISOString() };
        await tx.update(domainDnsRecords).set({
          details: sql`${JSON.stringify(details)}::jsonb - 'inboundVerifiedProvider' - 'cloudflareAddressRetry' - 'cloudflareAddressProvider'`,
        }).where(ownershipRecord(row));
      }
      await tx.update(domains).set({
        receiveProviderId, sendProviderId,
        updatedAt: new Date(),
      }).where(this.scope(organizationId, domainId));
    });
  }

  // ---- computation -------------------------------------------------------

  private async compute(organizationId: string, domain: DomainRow, prepare: boolean, options: SetupCheck): Promise<DomainSetupView> {
    let { routing, enableRouting } = options;
    const name = domain.name;
    await this.domainService.assertNameAvailable(name, domain.id);
    const live = this.lookups();
    const [nameservers, apexMx, connections, ownership] = await Promise.all([
      lookupNameservers(this.dns, name),
      live.mx(name),
      this.connections(organizationId),
      this.db.select().from(domainDnsRecords).where(ownershipRecord(domain)),
    ]);
    const manual = ownership[0]?.details.manual === true;
    if (manual) {
      prepare = false;
      routing = undefined;
      enableRouting = undefined;
    }
    const dnsHost = detectDnsHost(nameservers);
    const mailHost = detectMailHost(apexMx.map(({ exchange }) => exchange).filter((exchange) => clean(exchange) !== ""));

    const planned: PlannedRecord[] = [];
    const add = (record: (typeof planned)[number]) => {
      const key = `${record.type}:${record.name}:${record.value.toLowerCase()}`;
      if (!planned.some((existing) => `${existing.type}:${existing.name}:${existing.value.toLowerCase()}` === key)) planned.push(record);
    };
    if (ownership[0]) add({
      purpose: "ownership", group: "verification", provider: null, type: "TXT", name: ownership[0].name, value: ownership[0].value, optional: false,
    });

    const find = (id: string | null) => connections.find((connection) => connection.id === id) ?? null;
    const receiving = find(domain.receiveProviderId);
    const sending = find(domain.sendProviderId);
    const services: DomainSetupView["services"] = { receiving: null, sending: null };
    const native: NativeSetting[] = [];

    for (const [role, connection] of [["receive", receiving], ["send", sending]] as const) {
      if (!connection) continue;
      const link: ServiceLink = { role, id: connection.id, name: connection.name, driver: connection.driver, status: "ready" };
      if (connection.driver === "cloudflare") {
        for (const key of cloudflareKeys[role]) {
          native.push({ key, role, provider: "cloudflare", state: "unknown", dashboardUrl: cloudflareDashboard[key === "dmarc" ? "dns" : role] });
        }
      }
      let secrets: string[] = [];
      try {
        if (!connection.enabled) throw new ValidationError("This provider is disabled");
        const { fields } = connection.driver === "cloudflare" && role === "send"
          ? await this.providers.readConnectionSettings(organizationId, connection.id)
          : await this.providers.getRuntimeConnection(organizationId, connection.id, role);
        secrets = connectionSecrets(connection.driver, fields);
        const resendWanted = { sending: sending?.id === connection.id, receiving: receiving?.id === connection.id };
        const group = role === "receive" ? "receiving" : "sending";
        await this.planService(fields, domain, connection, link, (record) => add({ ...record, group }), {
          live, native, prepare, resendWanted, routing, enableRouting, manual,
          prepareNative: prepare && (options.prepareNative ?? !!options.actor),
          restricted: !!options.actor?.domainIds, enableSubaddressing: options.enableSubaddressing,
          selectedAddresses: ownership[0]?.details.cloudflareAddressProvider === connection.id,
        });
      } catch (error) {
        const reason = error instanceof CloudflareApiError ? error.setupReason
          : error instanceof ProviderError && error.responseCode === "cloudflareRuleLimit" ? "cloudflareRuleLimit" : undefined;
        if (reason) {
          link.status = "action";
          link.reason = reason;
          link.requiresDashboard = true;
        } else {
          link.status = "error";
          link.reason = "vendorError";
          link.message = vendorMessage(error, secrets);
        }
      }
      services[role === "receive" ? "receiving" : "sending"] = link;
    }

    if (sending && sending.driver !== "cloudflare") {
      const existing = (await live.txt(`_dmarc.${name}`)).filter(isDmarc);
      add({ purpose: "dmarc", group: "sending", provider: null, type: "TXT", name: `_dmarc.${name}`, value: existing[0] ?? dmarcBaseline, optional: true });
    }

    const records = await Promise.all(planned.map((record) => this.evaluate(record, name, live, planned)));
    const ownershipLive = records.some((record) => record.purpose === "ownership" && record.state === "ok");
    const automation = manual ? null : await this.automationFor(domain, dnsHost, connections);
    if (services.receiving?.status === "ready" && ownershipLive
      && records.every((record) => record.group !== "receiving" || record.state === "ok")
      && ownership[0]?.details.inboundVerifiedProvider !== services.receiving.id) {
      services.receiving.status = "pending";
      services.receiving.reason = "awaitingInboundTest";
    }
    const replacesMailHost = Boolean(mailHost && mailHost.id !== receiving?.driver
      && records.some((record) => record.purpose === "receiving" && record.type === "MX" && record.name === name && record.state === "replace"));
    const servicesReady = [services.receiving, services.sending]
      .every((service) => !service || service.status === "ready" || service.status === "info");
    const ready = ownershipLive && servicesReady && records.every((record) => record.state === "ok" || record.optional)
      && !native.some(({ key, state }) => key === "subaddressing" && state === "action")
      && Boolean(services.receiving || services.sending);
    return {
      domain: publicDomain(domain), native, manual, dnsHost, mailHost, services, connections, records, automation, replacesMailHost, ready,
    };
  }

  private async planService(
    fields: Record<string, string>, domain: DomainRow, connection: Connection, link: ServiceLink,
    add: (record: Omit<PlannedRecord, "group">) => void,
    options: {
      live: Lookups; native: NativeSetting[]; prepare: boolean; resendWanted: { sending: boolean; receiving: boolean };
      routing?: CloudflareRouting; enableRouting?: RoutingApproval; selectedAddresses: boolean; manual: boolean; prepareNative: boolean;
      restricted: boolean; enableSubaddressing?: SetupCheck["enableSubaddressing"];
    },
  ) {
    const { live, native, prepare, resendWanted, routing, enableRouting, selectedAddresses, manual, prepareNative } = options;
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
          item.fix = state === "action" ? manual ? "dashboard" : fix : undefined;
        };
        if (!inbound) {
          const dmarc = (await live.txt(`_dmarc.${domain.name}`)).some(isDmarc);
          setting("dmarc", dmarc ? "ok" : "action", dmarc, "dashboard");
        }
        if ((manual && inbound) || !apiToken || !accountId) {
          if (!inbound) {
            link.status = "action";
            link.requiresDashboard = true;
            link.reason = "cloudflareManagesSending";
            return;
          }
          // Manually deployed Workers need only a webhook secret. Operators manage their zone rules.
          const routes = await live.mx(domain.name);
          if (!routes.length || !routes.every(({ exchange }) => /^route[0-9]+\.mx\.cloudflare\.net$/.test(clean(exchange)))) {
            link.requiresDashboard = true;
            link.status = "action";
            link.reason = "cloudflareRoutingOff";
          }
          return;
        }
        const client = new CloudflareSetupClient(apiToken, this.options.fetch);
        if (!inbound) {
          // Recipient eligibility is advisory. Older accounts and restricted tokens may omit it.
          const mode = await client.recipientMode(accountId).catch(() => undefined);
          if (mode) setting("recipientMode", mode === "verified_only" ? "action" : "ok", mode, "dashboard");
          try {
            const zone = await this.findCloudflareZone(domain.name, apiToken, accountId);
            if (!zone) throw new ValidationError("This domain needs a zone in the provider's Cloudflare account");
            const sending = await client.sendingDomain(zone.id, domain.name);
            setting("sendingDomain", sending ? "ok" : "action", !!sending);
            if (!sending) {
              setting("dropSuppressedRecipients", "notNeeded");
              setting("previewEnabled", "notNeeded");
            } else {
              if (sending.previewEnabled !== undefined) setting("previewEnabled", "ok", sending.previewEnabled);
              if (sending.dropSuppressedRecipients !== undefined) {
                const drop = sending.dropSuppressedRecipients;
                setting("dropSuppressedRecipients", drop ? "ok" : "action", drop);
                if (!drop && prepareNative) {
                  await client.enableDropSuppressed(zone.id, sending.id);
                  setting("dropSuppressedRecipients", "ok", true);
                }
              }
            }
            for (const record of sending?.records ?? []) {
              if (record.name.startsWith("_dmarc.")) continue;
              const purpose = record.name === (sending?.returnPathDomain ?? `cf-bounce.${domain.name}`) && (record.type === "MX" || isSpf(record.content))
                ? "returnPath" : purposeFor(record.type, record.name);
              const value = record.type === "TXT" && record.content.startsWith('"') && record.content.endsWith('"')
                ? record.content.slice(1, -1) : record.content;
              add({ purpose, provider: "cloudflare", type: record.type, name: record.name, value,
                priority: record.priority, optional: false });
            }
            if (!sending?.enabled || !sending.records.some((record) => record.name.includes("._domainkey."))) link.status = "pending";
            if (manual && !sending?.enabled) link.requiresDashboard = true;
            if (!sending) link.reason = "cloudflareManagesSending";
          } catch (error) {
            if (!(error instanceof CloudflareApiError && error.isPermissionError)) throw error;
            link.status = "action";
            link.reason = "cloudflareSendingPermission";
          }
          return;
        }
        const zone = await this.findCloudflareZone(domain.name, apiToken, accountId);
        if (!zone) throw new ValidationError("This domain needs a zone in the provider's Cloudflare account");
        const worker = fields.workerName ?? cloudflareWorkerName(connection.id);
        let plan = await client.plan(zone, worker, { domain: domain.name });
        if (plan.missingPermissions.length) throw new ValidationError("This Cloudflare token lacks the permissions needed to configure Email Routing");
        for (const record of plan.requiredRecords) {
          if (record.type !== "MX" && record.type !== "TXT") continue;
          add({ purpose: purposeFor(record.type, record.name), provider: "cloudflare", type: record.type,
            name: record.name, value: record.content, priority: record.priority, optional: false });
        }

        const subdomain = domain.name !== zone.name;
        const ourCatchAll = plan.catchAll?.enabled && plan.catchAll.action === "worker" && plan.catchAll.targets.includes(worker);
        const addresses = subdomain || routing === "addresses" || (routing === undefined && (selectedAddresses || (!ourCatchAll && plan.routesAddresses)));
        const mode = addresses ? "addresses" : ourCatchAll || routing === "all" ? "catchAll" : undefined;
        setting("routingEnabled", plan.routingEnabled ? "ok" : "action", plan.routingEnabled, plan.requiresDnsConfirmation ? "dashboard" : "auto");
        setting("routingMode", mode ? "ok" : "action", mode);
        setting("catchAllTarget", addresses ? "notNeeded" : ourCatchAll ? "ok" : "action",
          subdomain ? undefined : ourCatchAll ? "worker" : plan.catchAllConflict ? "conflict" : "off");
        setting("addressRules", addresses ? "ok" : "notNeeded", plan.addressRulesUsed ?? undefined);
        const needsPlus = addresses && domain.subaddressing;
        const showPlus = () => setting("subaddressing", !needsPlus ? "notNeeded"
          : plan.supportSubaddress === null ? "unknown" : plan.supportSubaddress ? "ok" : "action",
          plan.supportSubaddress ?? undefined, options.restricted ? "dashboard" : "auto");
        showPlus();
        if (subdomain && routing === "all") {
          link.status = "action";
          link.reason = "cloudflareSubdomainLiteralOnly";
          return;
        }
        const emails = addresses ? await this.addressesFor(domain) : [];
        if (addresses && (emails.length > cloudflareRuleLimit || requiredRuleCount(plan, emails) > cloudflareRuleLimit)) {
          setting("addressRules", "action", plan.addressRulesUsed ?? undefined, "dashboard");
          link.status = "action";
          link.reason = "cloudflareRuleLimit";
          return;
        }
        if (!subdomain && routing === "addresses" && !selectedAddresses) {
          await this.db.update(domainDnsRecords).set({
            details: sql`${domainDnsRecords.details} || ${JSON.stringify({ cloudflareAddressProvider: connection.id })}::jsonb`,
          }).where(ownershipRecord(domain));
        }
        if (!addresses && plan.catchAllConflict && routing !== "all") {
          link.status = "action";
          link.reason = "cloudflareCatchAllConflict";
          link.message = plan.catchAll?.targets.join(", ");
          return;
        }
        // The zone can already be enabled when this apply first publishes the subdomain's records.
        if (!plan.routingEnabled || (subdomain && enableRouting)) {
          if (enableRouting?.zoneId !== zone.id || plan.requiresDnsConfirmation) {
            if (plan.requiresDnsConfirmation) link.requiresDashboard = true;
            link.status = "action";
            link.reason = "cloudflareRoutingOff";
            return;
          }
          const wantedMx = plan.requiredRecords.filter((record) => record.type === "MX");
          const wantedSpf = plan.requiredRecords.find((record) => record.type === "TXT" && isSpf(record.content));
          const current = await client.listRecords(zone.id, domain.name);
          const currentMx = current.filter((record) => record.type === "MX");
          const currentSpf = current.filter((record) => record.type === "TXT" && isSpf(record.content));
          const hasMx = wantedMx.length > 0 && currentMx.length === wantedMx.length && wantedMx.every((wanted) =>
            currentMx.some((record) => clean(record.content) === clean(wanted.content) && record.priority === (wanted.priority ?? 10)));
          const hasSpf = wantedSpf && currentSpf.length === 1 && currentSpf.every((record) =>
            mergeSpfMechanisms(record.content, wantedSpf.content) === unquote(record.content));
          const { nativeRecords } = enableRouting;
          const native = nativeRecords && !current.some((record) => record.type === "CNAME")
            && !currentMx.length && !currentSpf.length && plan.requiredRecords.length === nativeRecords.length
            && plan.requiredRecords.every((required) => nativeRecords.some((record) =>
              record.type === required.type && record.name === required.name && record.value === required.content
              && record.priority === required.priority));
          if (!native && (!hasMx || !hasSpf)) {
            link.status = "action";
            link.reason = "cloudflareRoutingOff";
            return;
          }
          await client.enableRouting(plan);
          plan = await client.plan(zone, worker, { domain: domain.name });
          if (!plan.routingEnabled || plan.missingPermissions.length) {
            link.status = "pending";
            return;
          }
          setting("routingEnabled", "ok", true);
          showPlus();
        }
        if (!routing && !ourCatchAll && !addresses) {
          link.status = "action";
          link.reason = "cloudflareRoutingChoice";
          return;
        }
        if (addresses) {
          const approval = options.enableSubaddressing;
          if (prepare && !options.restricted && approval?.zoneId === zone.id && Date.parse(approval.expiresAt) > Date.now()
            && needsPlus && plan.supportSubaddress === false) {
            await client.enableSubaddressing(zone.id);
            setting("subaddressing", "ok", true);
          }
          if (!emails.length) {
            link.status = "pending";
            link.reason = "cloudflareAwaitingAddresses";
          } else if (prepare) {
            const used = await client.routeAddresses(zone.id, worker, emails);
            setting("addressRules", "ok", used);
          }
        } else if (prepare) {
          if (!ourCatchAll) await client.routeCatchAll(zone.id, worker);
          setting("catchAllTarget", "ok", "worker");
          if (routing === "all" && selectedAddresses) {
            await this.db.update(domainDnsRecords).set({ details: sql`${domainDnsRecords.details} - 'cloudflareAddressProvider'` })
              .where(and(ownershipRecord(domain), sql`${domainDnsRecords.details}->>'cloudflareAddressProvider' = ${connection.id}`));
          }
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

  private async addressesFor(domain: DomainRow) {
    const [addresses, aliases] = await Promise.all([
      this.db.select({ email: inboxes.email }).from(inboxes).where(and(
        eq(inboxes.organizationId, domain.organizationId), eq(inboxes.domainId, domain.id), eq(inboxes.active, true),
      )),
      this.db.select({ email: inboxAliases.email }).from(inboxAliases).innerJoin(inboxes, and(
        eq(inboxes.organizationId, inboxAliases.organizationId), eq(inboxes.id, inboxAliases.inboxId), eq(inboxes.active, true),
      )).where(and(
        eq(inboxAliases.organizationId, domain.organizationId), eq(inboxAliases.domainId, domain.id), eq(inboxAliases.active, true),
      )),
    ]);
    return [...new Set([...addresses, ...aliases].map(({ email }) => email.toLowerCase()))];
  }

  private async evaluate(record: Omit<SetupRecord, "state" | "current" | "host" | "id">, domain: string, live: Lookups,
    planned: { type: string; name: string; value: string }[],
  ): Promise<SetupRecord> {
    const base = { ...record, host: hostLabel(record.name, domain), id: `${record.type}:${record.name}:${record.value}` };
    if (record.type === "MX") {
      const current = (await live.mx(record.name)).map(({ exchange, priority }) => ({ exchange: clean(exchange), priority }));
      const listed = current.map(({ exchange, priority }) => `${priority} ${exchange || "."}`);
      if (record.name === domain && current.some(({ exchange }) => exchange === "")) {
        return { ...base, state: "replace", current: listed };
      }
      const wanted = clean(record.value);
      const ours = current.find(({ exchange, priority }) => exchange === wanted && priority === (record.priority ?? 10));
      if (ours) {
        // Mail goes to the lowest priority value, so other hosts at or in front of ours still have to go.
        const wantedHosts = planned.filter((item) => item.type === "MX" && item.name === record.name).map((item) => clean(item.value));
        const blocking = current.some(({ exchange, priority }) => !wantedHosts.includes(exchange)
          && (record.provider === "cloudflare" || priority <= ours.priority));
        return { ...base, state: blocking ? "replace" : "ok", current: listed };
      }
      return { ...base, state: current.length ? "replace" : "missing", current: listed };
    }
    if (record.type === "CNAME") {
      const current = (await live.cname(record.name)).map(clean);
      if (current.includes(clean(record.value))) return { ...base, state: "ok", current };
      return { ...base, state: current.length ? "update" : "missing", current };
    }
    const values = (await live.txt(record.name));
    if (isSpf(record.value)) {
      const spf = values.filter(isSpf);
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
    const ok = values.some((value) => compact(value) === compact(record.value));
    return { ...base, state: ok ? "ok" : "missing", current: [] };
  }

  private async automationFor(domain: DomainRow, dnsHost: DnsHost | null, connections: Connection[]): Promise<DomainAutomation | null> {
    const tokenUrl = cloudflareTokenTemplateUrl();
    if (await this.cloudflareDns(domain, connections)) return { provider: "cloudflare", state: "ready", tokenUrl };
    return dnsHost?.id === "cloudflare" ? { provider: "cloudflare", state: "needsToken", tokenUrl } : null;
  }

  /** Trusted entry point for authorized domain operations. */
  async cloudflareDns(domain: DomainRow, connections?: Connection[]): Promise<CloudflareDnsService | null> {
    return (await this.cloudflareDnsAccess(domain, connections))?.service ?? null;
  }

  private async cloudflareDnsAccess(domain: DomainRow, connections?: Connection[]) {
    const { organizationId } = domain;
    const credentials = domain.dnsCredentials
      ? { apiToken: this.decryptToken(organizationId, domain.id, domain.dnsCredentials.encrypted) }
      : await this.connectionForDns(organizationId, domain, connections ?? await this.connections(organizationId));
    if (!credentials) return null;
    const service = new CloudflareDnsService({
      ...credentials, confirmationSecret: this.options.confirmationSecret, fetch: this.options.fetch,
    });
    return { service, apiToken: credentials.apiToken };
  }

  private async connectionForDns(organizationId: string, domain: DomainRow, connections: Connection[]) {
    let best: { apiToken: string; zone: { name: string; id: string } } | null = null;
    for (const connection of connections) {
      if (!connection.enabled || connection.driver !== "cloudflare") continue;
      try {
        const { fields } = await this.providers.readConnectionSettings(organizationId, connection.id);
        if (!fields.apiToken) continue;
        const zone = await this.findCloudflareZone(domain.name, fields.apiToken, fields.accountId);
        if (zone && (!best || zone.name.length > best.zone.name.length)) {
          best = { apiToken: fields.apiToken, zone: { id: zone.id, name: zone.name } };
          if (zone.name === domain.name) break;
        }
      } catch (error) {
        if (!(error instanceof ProviderError || error instanceof AppError)) throw error;
      }
    }
    return best;
  }

  private async findCloudflareZone(domain: string, token: string, accountId?: string) {
    const zones = await new CloudflareSetupClient(token, this.options.fetch).listZones();
    return matchingCloudflareZone(zones, domain, accountId);
  }

  // ---- persistence & helpers --------------------------------------------

  /** Stores the planned records so verification and the API report the same requirements the UI shows. */
  private async saveRecords(view: DomainSetupView) {
    const { id: domainId, organizationId } = view.domain;
    await this.db.transaction(async (tx) => {
      const [current] = await tx.select({ receive: domains.receiveProviderId, send: domains.sendProviderId })
        .from(domains).where(this.scope(organizationId, domainId)).for("update");
      if (!current) throw new NotFoundError();
      if (current.receive !== view.domain.receiveProviderId || current.send !== view.domain.sendProviderId) {
        throw new ConflictError("Domain providers changed during setup");
      }
      await tx.delete(domainDnsRecords).where(and(
        eq(domainDnsRecords.domainId, domainId), sql`${domainDnsRecords.details}->>'source' = 'setup'`,
      ));
      const rows = view.records.filter((record) => record.purpose !== "ownership").map((record) => ({
        domainId, type: record.type, name: record.name, value: record.value,
        details: { source: "setup", purpose: record.purpose, ...(record.type === "MX" ? { priority: record.priority ?? 10 } : {}) },
      }));
      if (rows.length) await tx.insert(domainDnsRecords).values(rows).onConflictDoNothing();
    });
  }

  private lookups() {
    const cache = new Map<string, Promise<unknown>>();
    const cached = <T>(key: string, run: () => Promise<T>): Promise<T> => {
      if (!cache.has(key)) cache.set(key, run().catch(() => [] as unknown as T));
      return cache.get(key) as Promise<T>;
    };
    return {
      txt: (name: string) => cached(`txt:${name}`, async () => (await this.dns.resolveTxt(name)).map((chunks) => chunks.join(""))),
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
