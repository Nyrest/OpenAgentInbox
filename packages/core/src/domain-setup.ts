import { decryptSecret, domainDnsRecords, domains, encryptSecret, providerConnections, type Db } from "@openagentinbox/db";
import {
  AwsSetupClient, AwsSetupError, CloudflareApiError, CloudflareDnsService, CloudflareSetupClient, cloudflareTokenTemplateUrl, createLiveDnsResolver,
  detectDnsHost, detectMailHost, lookupNameservers, ProviderError, ResendDomainsClient, sesInboundMxRecord, validateAwsCredentials,
  type AwsCredentials, type CloudflareDnsChange, type DnsHost, type LiveDnsResolver, type MailHost, type ProviderFetch,
} from "@openagentinbox/providers";
import { AppError, ConflictError, NotFoundError, ValidationError, type ActorContext } from "@openagentinbox/shared";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { AuthzService } from "./authz";
import { publicDomain, type DomainService, type PublicDomain } from "./domain-service";
import type { ProviderService } from "./provider-service";

const managers = ["owner", "admin"] as const;
const id = z.string().min(1).max(128);

export const domainLinkInputSchema = z.strictObject({
  receiving: id.nullable().optional(),
  sending: id.nullable().optional(),
});
export const domainDnsTokenInputSchema = z.strictObject({ apiToken: z.string().trim().min(20).max(512) });
export const domainAutoConfigureInputSchema = z.strictObject({
  confirmationToken: z.string().min(1).max(2048).optional(),
  expiresAt: z.iso.datetime().optional(),
});

/** Why a record is needed, in terms the UI explains to people. */
export type SetupRecordPurpose = "ownership" | "receiving" | "signing" | "senderPolicy" | "dmarc";
/**
 * ok: the record is live. missing: add it. update: an existing record at this name must change (for example SPF).
 * replace: other records at this name must be removed (for example MX records pointing at another mail service).
 */
export type SetupRecordState = "ok" | "missing" | "update" | "replace";
export type SetupRecord = {
  id: string;
  purpose: SetupRecordPurpose;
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
  | "noDnsNeeded" | "cloudflareRoutingOff" | "cloudflareManagesSending" | "resendReceivingOff" | "resendNotAdded"
  | "sesNotAdded" | "sesReceivingRegion" | "vendorError";
export type ServiceLink = {
  direction: "inbound" | "outbound";
  id: string;
  name: string;
  driver: string;
  status: ServiceStatus;
  reason?: ServiceReason;
  message?: string;
};
export type DomainAutomation = {
  provider: "cloudflare";
  state: "ready" | "needsToken" | "needsOwnership";
  tokenUrl: string;
};
export type DomainSetupView = {
  domain: PublicDomain;
  dnsHost: DnsHost | null;
  mailHost: MailHost | null;
  services: { receiving: ServiceLink | null; sending: ServiceLink | null };
  connections: { id: string; name: string; driver: string; direction: "inbound" | "outbound"; enabled: boolean }[];
  records: SetupRecord[];
  automation: DomainAutomation | null;
  /** Following the plan moves incoming mail away from the mail service the domain uses today. */
  replacesMailHost: boolean;
  ready: boolean;
};
export type DomainSetupOptions = {
  /** Secret that signs DNS change previews so only the reviewed changes can be applied. */
  confirmationSecret: string;
  env?: { APP_ENCRYPTION_KEY?: string };
  dns?: LiveDnsResolver;
  fetch?: ProviderFetch;
  createAwsClient?: (credentials: AwsCredentials) => AwsSetupClient;
  /** Server-wide Cloudflare DNS token. Used only after the domain's ownership record is live. */
  serverCloudflareToken?: string;
};

type DomainRow = typeof domains.$inferSelect;
type Connection = DomainSetupView["connections"][number];
type Lookups = ReturnType<DomainSetupService["lookups"]>;

const dmarcBaseline = "v=DMARC1; p=none";
/**
 * The records the guided setup asks for: the ownership proof plus the records the linked services need.
 * DMARC is only recommended and extra records people track themselves aren't requirements, so neither counts.
 */
const requiredSetupRecord = sql`(
  (${domainDnsRecords.type} = 'TXT' and ${domainDnsRecords.name} = ('_openagentinbox.' || ${domains.name}))
  or (${domainDnsRecords.details}->>'source' = 'setup' and coalesce(${domainDnsRecords.details}->>'purpose', '') <> 'dmarc')
)`;
const clean = (value: string) => value.trim().toLowerCase().replace(/\.$/, "");
const unquote = (value: string) => value.trim().replace(/^"|"$/g, "");
const isSpf = (value: string) => /^v=spf1(?:\s|$)/i.test(unquote(value));
const isDmarc = (value: string) => /^v=DMARC1(?:\s*;|\s*$)/i.test(unquote(value));
const compact = (value: string) => unquote(value).replace(/\s+/g, "").replace(/;+$/, "").toLowerCase();

function hostLabel(name: string, domain: string) {
  return name === domain ? "@" : name.endsWith(`.${domain}`) ? name.slice(0, -(domain.length + 1)) : name;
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

function vendorMessage(error: unknown): string {
  if (error instanceof AppError || error instanceof ProviderError) return error.message;
  return "The provider couldn't be reached";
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

  constructor(
    private readonly db: Db,
    private readonly authz: AuthzService,
    private readonly providers: ProviderService,
    private readonly domainService: DomainService,
    private readonly options: DomainSetupOptions,
  ) {
    this.dns = options.dns ?? createLiveDnsResolver();
  }

  /** Domains with their linked services and the record progress saved by the last check. */
  async summaries(actor: ActorContext, organizationId: string) {
    await this.authorize(actor, organizationId);
    const [rows, connections, counts] = await Promise.all([
      this.db.select().from(domains).where(eq(domains.organizationId, organizationId)).orderBy(domains.name, domains.id),
      this.connections(organizationId),
      this.db.select({
        domainId: domainDnsRecords.domainId,
        total: sql<number>`count(*)::int`,
        verified: sql<number>`count(*) filter (where ${domainDnsRecords.status} = 'verified')::int`,
      }).from(domainDnsRecords).innerJoin(domains, eq(domains.id, domainDnsRecords.domainId))
        .where(and(eq(domains.organizationId, organizationId), requiredSetupRecord))
        .groupBy(domainDnsRecords.domainId),
    ]);
    const byId = new Map(connections.map((connection) => [connection.id, connection]));
    const countBy = new Map(counts.map((row) => [row.domainId, row]));
    return rows.map((row) => {
      const receiving = row.inboundProviderId ? byId.get(row.inboundProviderId) : undefined;
      const sending = row.outboundProviderId ? byId.get(row.outboundProviderId) : undefined;
      const count = countBy.get(row.id);
      return {
        ...publicDomain(row),
        receiving: receiving?.direction === "inbound" ? { id: receiving.id, name: receiving.name, driver: receiving.driver } : null,
        sending: sending?.direction === "outbound" ? { id: sending.id, name: sending.name, driver: sending.driver } : null,
        records: { total: count?.total ?? 0, verified: count?.verified ?? 0 },
      };
    });
  }

  /** Reads the current state without changing anything at vendors or in DNS. */
  async view(actor: ActorContext, organizationId: string, domainId: string): Promise<DomainSetupView> {
    await this.authorize(actor, organizationId);
    return this.compute(organizationId, await this.load(organizationId, domainId), false);
  }

  /**
   * Prepares vendors for the linked services, saves the records the domain needs, and checks them in live DNS.
   * Safe to call repeatedly: it only adds what's missing at the vendors.
   */
  async check(actor: ActorContext, organizationId: string, domainId: string): Promise<DomainSetupView> {
    await this.authorize(actor, organizationId);
    const prepared = await this.compute(organizationId, await this.load(organizationId, domainId), true);
    await this.saveRecords(prepared);
    try {
      await this.domainService.verify(actor, organizationId, domainId);
    } catch (error) {
      if (!(error instanceof ConflictError)) throw error;
      // DNS lookups failed temporarily; the view below still reports what could be read.
    }
    return this.compute(organizationId, await this.load(organizationId, domainId), false);
  }

  /** Chooses which connected services receive and send mail for the domain. */
  async link(actor: ActorContext, organizationId: string, domainId: string, input: unknown): Promise<DomainSetupView> {
    await this.authorize(actor, organizationId);
    const parsed = parse(domainLinkInputSchema, input);
    const connections = await this.connections(organizationId);
    const pick = (value: string | null | undefined, direction: "inbound" | "outbound") => {
      if (value === undefined || value === null) return value;
      const found = connections.find((connection) => connection.id === value && connection.direction === direction);
      if (!found) throw new NotFoundError();
      return found.id;
    };
    const inboundProviderId = pick(parsed.receiving, "inbound");
    const outboundProviderId = pick(parsed.sending, "outbound");
    await this.db.update(domains).set({
      ...(inboundProviderId !== undefined ? { inboundProviderId } : {}),
      ...(outboundProviderId !== undefined ? { outboundProviderId } : {}),
      updatedAt: new Date(),
    }).where(this.scope(organizationId, domainId));
    return this.check(actor, organizationId, domainId);
  }

  /** Saves a Cloudflare token that can edit this domain's DNS, so records can be added in one click. */
  async connectCloudflare(actor: ActorContext, organizationId: string, domainId: string, input: unknown) {
    await this.authorize(actor, organizationId);
    const { apiToken } = parse(domainDnsTokenInputSchema, input);
    const domain = await this.load(organizationId, domainId);
    let zone: { id: string; name: string } | undefined;
    try {
      const zones = await new CloudflareSetupClient(apiToken, this.options.fetch).listZones();
      zone = zones.filter((candidate) => domain.name === candidate.name || domain.name.endsWith(`.${candidate.name}`))
        .sort((a, b) => b.name.length - a.name.length)[0];
    } catch (error) {
      if ((error instanceof CloudflareApiError && error.isPermissionError) || error instanceof ValidationError) {
        return { ok: false as const, problem: "invalidToken" as const };
      }
      return { ok: false as const, problem: "vendor" as const, message: vendorMessage(error) };
    }
    if (!zone) return { ok: false as const, problem: "zoneNotFound" as const };
    await this.db.update(domains).set({
      dnsCredentials: { encrypted: this.encryptToken(organizationId, domain.id, apiToken) },
      cloudflareZoneId: zone.id, updatedAt: new Date(),
    }).where(this.scope(organizationId, domainId));
    return { ok: true as const, view: await this.compute(organizationId, await this.load(organizationId, domainId), false) };
  }

  async disconnectDns(actor: ActorContext, organizationId: string, domainId: string): Promise<DomainSetupView> {
    await this.authorize(actor, organizationId);
    await this.db.update(domains).set({ dnsCredentials: null, updatedAt: new Date() }).where(this.scope(organizationId, domainId));
    return this.compute(organizationId, await this.load(organizationId, domainId), false);
  }

  /**
   * Adds the missing records through Cloudflare. MX and SPF changes are only applied with the confirmation
   * token from the preview the user reviewed; any DNS change since then requires a new review.
   */
  async autoConfigure(actor: ActorContext, organizationId: string, domainId: string, input: unknown) {
    await this.authorize(actor, organizationId);
    const parsed = parse(domainAutoConfigureInputSchema, input);
    const domain = await this.load(organizationId, domainId);
    const view = await this.compute(organizationId, domain, true);
    await this.saveRecords(view);
    const pending = view.records.filter((record) => record.state !== "ok");
    if (!pending.length) return { status: "done" as const, applied: 0, view: await this.check(actor, organizationId, domainId) };

    const access = await this.cloudflareAccess(organizationId, domain, view);
    if (access === "needsOwnership") return { status: "needsOwnership" as const, view };
    if (!access) throw new ValidationError("Connect Cloudflare to add the records automatically");

    const service = new CloudflareDnsService({ apiToken: access, confirmationSecret: this.options.confirmationSecret, fetch: this.options.fetch });
    let zone: { id: string; name: string } | null;
    try {
      zone = await service.findZone(domain.name);
    } catch (error) {
      throw new ValidationError(vendorMessage(error));
    }
    if (!zone) return { status: "zoneNotFound" as const, view };
    const desired = pending.map((record) => ({
      type: record.type, name: record.name, content: record.value, ...(record.type === "MX" ? { priority: record.priority ?? 10 } : {}),
    }));
    const preview = await service.preview(zone.id, desired);
    if (preview.requiresConfirmation && !parsed.confirmationToken) {
      return {
        status: "needsConfirmation" as const, view, changes: preview.changes as CloudflareDnsChange[],
        confirmationToken: preview.confirmationToken!, expiresAt: preview.expiresAt,
      };
    }
    let applied: number;
    try {
      ({ applied } = await service.apply({ ...preview, expiresAt: parsed.expiresAt ?? preview.expiresAt }, parsed.confirmationToken));
    } catch (error) {
      if (error instanceof ConflictError) return { status: "changed" as const, view };
      throw new ValidationError(vendorMessage(error));
    }
    if (domain.cloudflareZoneId !== zone.id) {
      await this.db.update(domains).set({ cloudflareZoneId: zone.id, updatedAt: new Date() }).where(this.scope(organizationId, domainId));
    }
    return { status: "applied" as const, applied, view: await this.check(actor, organizationId, domainId) };
  }

  /**
   * Called after a provider wizard finishes for a domain: adds the domain if needed and links the new connections.
   * Returns null when the domain belongs to another workspace.
   */
  async registerFromProvider(
    actor: ActorContext, organizationId: string,
    input: { domain: string; inboundId?: string; outboundId?: string; cloudflareToken?: string },
  ): Promise<string | null> {
    await this.authorize(actor, organizationId);
    const name = clean(input.domain);
    let [row] = await this.db.select().from(domains)
      .where(and(eq(domains.organizationId, organizationId), eq(sql`lower(${domains.name})`, name)));
    if (!row) {
      try {
        const created = await this.domainService.create(actor, organizationId, { name });
        row = await this.load(organizationId, created.id);
      } catch (error) {
        if (error instanceof ConflictError) return null;
        throw error;
      }
    }
    await this.db.update(domains).set({
      ...(input.inboundId ? { inboundProviderId: input.inboundId } : {}),
      ...(input.outboundId ? { outboundProviderId: input.outboundId } : {}),
      ...(input.cloudflareToken && !row.dnsCredentials
        ? { dnsCredentials: { encrypted: this.encryptToken(organizationId, row.id, input.cloudflareToken) } } : {}),
      updatedAt: new Date(),
    }).where(this.scope(organizationId, row.id));
    return row.id;
  }

  // ---- computation -------------------------------------------------------

  private async compute(organizationId: string, domain: DomainRow, prepare: boolean): Promise<DomainSetupView> {
    const name = domain.name;
    const live = this.lookups();
    const [nameservers, apexMx, connections, ownership] = await Promise.all([
      lookupNameservers(this.dns, name),
      live.mx(name),
      this.connections(organizationId),
      this.db.select().from(domainDnsRecords).where(and(
        eq(domainDnsRecords.domainId, domain.id), eq(domainDnsRecords.type, "TXT"), eq(domainDnsRecords.name, `_openagentinbox.${name}`),
      )),
    ]);
    const dnsHost = detectDnsHost(nameservers);
    const mailHost = detectMailHost(apexMx.map(({ exchange }) => exchange));

    const planned: Omit<SetupRecord, "state" | "current" | "host" | "id">[] = [];
    const add = (record: (typeof planned)[number]) => {
      const key = `${record.type}:${record.name}:${record.value.toLowerCase()}`;
      if (!planned.some((existing) => `${existing.type}:${existing.name}:${existing.value.toLowerCase()}` === key)) planned.push(record);
    };
    if (ownership[0]) add({ purpose: "ownership", provider: null, type: "TXT", name: ownership[0].name, value: ownership[0].value, optional: false });

    const find = (id: string | null, direction: "inbound" | "outbound") =>
      id ? connections.find((connection) => connection.id === id && connection.direction === direction) ?? null : null;
    const receiving = find(domain.inboundProviderId, "inbound");
    const sending = find(domain.outboundProviderId, "outbound");
    const services: DomainSetupView["services"] = { receiving: null, sending: null };
    const resendWanted = { sending: sending?.driver === "resend", receiving: receiving?.driver === "resend" };

    for (const connection of [receiving, sending]) {
      if (!connection) continue;
      const link: ServiceLink = { direction: connection.direction, id: connection.id, name: connection.name, driver: connection.driver, status: "ready" };
      try {
        await this.planService(organizationId, domain, connection, link, add, apexMx.map(({ exchange }) => clean(exchange)), prepare, resendWanted);
      } catch (error) {
        link.status = "error";
        link.reason = "vendorError";
        link.message = vendorMessage(error);
      }
      services[connection.direction === "inbound" ? "receiving" : "sending"] = link;
    }

    if (sending) {
      const existing = (await live.txt(`_dmarc.${name}`)).filter(isDmarc);
      add({ purpose: "dmarc", provider: null, type: "TXT", name: `_dmarc.${name}`, value: existing[0] ?? dmarcBaseline, optional: true });
    }

    const records = await Promise.all(planned.map((record) => this.evaluate(record, name, live)));
    const ownershipLive = records.some((record) => record.purpose === "ownership" && record.state === "ok");
    const automation = await this.automationFor(organizationId, domain, dnsHost, connections, ownershipLive);
    const replacesMailHost = Boolean(mailHost && mailHost.id !== receiving?.driver
      && records.some((record) => record.purpose === "receiving" && record.type === "MX" && record.name === name && record.state === "replace"));
    const servicesReady = [services.receiving, services.sending]
      .every((service) => !service || service.status === "ready" || service.status === "info");
    const ready = ownershipLive && servicesReady && records.every((record) => record.state === "ok" || record.optional)
      && Boolean(services.receiving || services.sending);
    return {
      domain: publicDomain(domain), dnsHost, mailHost, services, connections, records, automation, replacesMailHost, ready,
    };
  }

  private async planService(
    organizationId: string, domain: DomainRow, connection: Connection, link: ServiceLink,
    add: (record: Omit<SetupRecord, "state" | "current" | "host" | "id">) => void,
    apexMx: string[], prepare: boolean, resendWanted: { sending: boolean; receiving: boolean },
  ) {
    const inbound = connection.direction === "inbound";
    const purposeFor = (type: string, name: string): SetupRecordPurpose =>
      type === "MX" && name === domain.name ? "receiving" : name.includes("._domainkey.") ? "signing" : "senderPolicy";

    switch (connection.driver) {
      case "imap":
      case "pop3":
      case "smtp":
        link.reason = "noDnsNeeded";
        return;
      case "cloudflare":
        if (inbound) {
          // Email Routing manages its own MX and SPF records when it's turned on.
          if (!apexMx.some((exchange) => exchange.endsWith(".mx.cloudflare.net"))) {
            link.status = "action";
            link.reason = "cloudflareRoutingOff";
          }
        } else {
          link.status = "info";
          link.reason = "cloudflareManagesSending";
        }
        return;
      case "ses": {
        const { fields } = await this.providers.readConnectionSettings(organizationId, connection.id);
        const credentials = validateAwsCredentials({
          region: fields.region ?? "", accessKeyId: fields.accessKeyId ?? "", secretAccessKey: fields.secretAccessKey ?? "",
        });
        if (inbound) {
          const mx = sesInboundMxRecord(credentials.region, domain.name);
          add({ purpose: "receiving", provider: "ses", type: "MX", name: domain.name, value: mx.value, priority: mx.priority, optional: false });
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
          if (!identity.verified) link.status = "pending";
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
        const { fields } = await this.providers.readConnectionSettings(organizationId, connection.id);
        const client = new ResendDomainsClient(fields.apiKey ?? "", this.options.fetch);
        let found = await client.find(domain.name);
        if (!found && prepare) found = await client.create(domain.name, resendWanted);
        if (!found) {
          link.status = "action";
          link.reason = "resendNotAdded";
          return;
        }
        for (const record of found.records) {
          add({ purpose: purposeFor(record.type, record.name), provider: "resend", type: record.type, name: record.name, value: record.value, priority: record.priority, optional: false });
        }
        if (prepare && found.status !== "verified") await client.verify(found.id).catch(() => {});
        if (inbound && !found.receiving) {
          link.status = "action";
          link.reason = "resendReceivingOff";
        } else if (found.status !== "verified" && found.status !== "partially_verified") {
          link.status = "pending";
        }
        return;
      }
      default:
        link.reason = "noDnsNeeded";
    }
  }

  private async evaluate(record: Omit<SetupRecord, "state" | "current" | "host" | "id">, domain: string, live: Lookups): Promise<SetupRecord> {
    const base = { ...record, host: hostLabel(record.name, domain), id: `${record.type}:${record.name}:${record.value}` };
    if (record.type === "MX") {
      const current = (await live.mx(record.name)).map(({ exchange, priority }) => ({ exchange: clean(exchange), priority }));
      const listed = current.map(({ exchange, priority }) => `${priority} ${exchange}`);
      const wanted = clean(record.value);
      const ours = current.find(({ exchange }) => exchange === wanted);
      if (ours) {
        // Mail goes to the lowest priority value, so other hosts at or in front of ours still have to go.
        const blocking = current.some(({ exchange, priority }) => exchange !== wanted && priority <= ours.priority);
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

  private async automationFor(
    organizationId: string, domain: DomainRow, dnsHost: DnsHost | null, connections: Connection[], ownershipLive: boolean,
  ): Promise<DomainAutomation | null> {
    const tokenUrl = cloudflareTokenTemplateUrl();
    if (domain.dnsCredentials) return { provider: "cloudflare", state: "ready", tokenUrl };
    if (dnsHost?.id !== "cloudflare") return null;
    if (await this.connectionToken(organizationId, domain, connections)) return { provider: "cloudflare", state: "ready", tokenUrl };
    if (this.options.serverCloudflareToken) return { provider: "cloudflare", state: ownershipLive ? "ready" : "needsOwnership", tokenUrl };
    return { provider: "cloudflare", state: "needsToken", tokenUrl };
  }

  /** Returns a token for one-click changes, "needsOwnership" when only the server token could do it, or null. */
  private async cloudflareAccess(organizationId: string, domain: DomainRow, view: DomainSetupView): Promise<string | "needsOwnership" | null> {
    if (domain.dnsCredentials) return this.decryptToken(organizationId, domain.id, domain.dnsCredentials.encrypted);
    const token = await this.connectionToken(organizationId, domain, view.connections);
    if (token) return token;
    if (this.options.serverCloudflareToken) {
      // The server token can edit every zone in its account, so the domain must first prove it belongs here.
      const ownership = view.records.find((record) => record.purpose === "ownership");
      return ownership?.state === "ok" ? this.options.serverCloudflareToken : "needsOwnership";
    }
    return null;
  }

  /** A token from a Cloudflare connection set up for this domain (or its parent zone). */
  private async connectionToken(organizationId: string, domain: DomainRow, connections: Connection[]): Promise<string | null> {
    for (const connection of connections) {
      if (connection.driver !== "cloudflare" || connection.direction !== "inbound") continue;
      const { fields } = await this.providers.readConnectionSettings(organizationId, connection.id);
      const zone = clean(fields.domain ?? "");
      if (fields.apiToken && zone && (domain.name === zone || domain.name.endsWith(`.${zone}`))) return fields.apiToken;
    }
    return null;
  }

  // ---- persistence & helpers --------------------------------------------

  /** Stores the planned records so verification and the API report the same requirements the UI shows. */
  private async saveRecords(view: DomainSetupView) {
    const domainId = view.domain.id;
    await this.db.transaction(async (tx) => {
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
    return this.db.select({
      id: providerConnections.id, name: providerConnections.name, driver: providerConnections.driver,
      direction: providerConnections.direction, enabled: providerConnections.enabled,
    }).from(providerConnections).where(eq(providerConnections.organizationId, organizationId))
      .orderBy(providerConnections.direction, providerConnections.name);
  }

  private encryptToken(organizationId: string, domainId: string, token: string) {
    return encryptSecret(JSON.stringify({ organizationId, domainId, provider: "cloudflare", token: token.trim() }), this.options.env?.APP_ENCRYPTION_KEY);
  }

  private decryptToken(organizationId: string, domainId: string, encrypted: string): string {
    const stored = z.object({ organizationId: z.string(), domainId: z.string(), provider: z.literal("cloudflare"), token: z.string() })
      .parse(JSON.parse(decryptSecret(encrypted, this.options.env?.APP_ENCRYPTION_KEY)));
    if (stored.organizationId !== organizationId || stored.domainId !== domainId) throw new Error("Invalid DNS credential binding");
    return stored.token;
  }

  private authorize(actor: ActorContext, organizationId: string) {
    return this.authz.requireOrganization(actor, organizationId, managers, "domains:manage");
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
