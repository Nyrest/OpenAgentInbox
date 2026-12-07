import { decryptSecret, inboxes, inboxAliases, domainDnsRecords, domains, encryptSecret, member, organization, providerConnections, type Db } from "@openagentinbox/db";
import {
  AwsSetupClient, AwsSetupError, CloudflareApiError, CloudflareDnsService, CloudflareSetupClient, cloudflareTokenTemplateUrl, cloudflareWorkerName, createLiveDnsResolver,
  detectDnsHost, detectMailHost, lookupNameservers, ProviderError, ResendDomainsClient, sesInboundMxRecord, validateAwsCredentials,
  type AwsCredentials, type CloudflareDnsChange, type DnsHost, type LiveDnsResolver, type MailHost, type ProviderDriver, type ProviderFetch,
} from "@openagentinbox/providers";
import { AppError, ConflictError, NotFoundError, providerCapabilitiesSchema, providerDriverSchema, ValidationError, type ActorContext } from "@openagentinbox/shared";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { AuthzService } from "./authz";
import { DomainDnsUnavailableError, publicDomain, type DomainService, type PublicDomain } from "./domain-service";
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
  | "cloudflareCatchAllConflict" | "cloudflareRoutingChoice" | "cloudflareRoutingOff" | "cloudflareManagesSending" | "resendReceivingOff" | "resendSendingOff" | "resendNotAdded"
  | "sesNotAdded" | "sesReceivingRegion" | "vendorError";
type CloudflareRouting = "all" | "addresses";
type ProviderRole = "receive" | "send";
export type ServiceLink = {
  role: ProviderRole;
  id: string;
  name: string;
  driver: ProviderDriver;
  status: ServiceStatus;
  reason?: ServiceReason;
  message?: string;
};
export type DomainAutomation = {
  provider: "cloudflare";
  state: "ready" | "needsToken";
  tokenUrl: string;
};
export type DomainSetupView = {
  domain: PublicDomain;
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
};

type DomainRow = typeof domains.$inferSelect;
type RuntimeSettings = Awaited<ReturnType<ProviderService["readConnectionSettings"]>>;
type Connection = Omit<RuntimeSettings, "fields">;
type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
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
      const receiving = row.receiveProviderId ? byId.get(row.receiveProviderId) : undefined;
      const sending = row.sendProviderId ? byId.get(row.sendProviderId) : undefined;
      const count = countBy.get(row.id);
      return {
        ...publicDomain(row),
        receiving: receiving ? { id: receiving.id, name: receiving.name, driver: receiving.driver } : null,
        sending: sending ? { id: sending.id, name: sending.name, driver: sending.driver } : null,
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
  async check(actor: ActorContext, organizationId: string, domainId: string, routing?: CloudflareRouting): Promise<DomainSetupView> {
    await this.authorize(actor, organizationId);
    const prepared = await this.compute(organizationId, await this.load(organizationId, domainId), true, routing);
    await this.saveRecords(prepared);
    try {
      const { dnsRecords: _records, observedMx: _mx, ...verified } = await this.domainService.verify(actor, organizationId, domainId);
      prepared.domain = verified;
    } catch (error) {
      if (!(error instanceof DomainDnsUnavailableError)) throw error;
      // DNS lookups failed temporarily; the view below still reports what could be read.
    }
    return prepared;
  }

  /** Chooses which connected services receive and send mail for the domain. */
  async link(actor: ActorContext, organizationId: string | undefined, domainId: string, input: unknown): Promise<DomainSetupView> {
    organizationId ??= actor.organizationId ?? await this.organizationForDomain(actor, domainId);
    await this.authorize(actor, organizationId);
    const parsed = parse(domainLinkInputSchema, input);
    await this.saveLinks(actor, organizationId, domainId, parsed);
    return this.check(actor, organizationId, domainId);
  }

  /** Saves a Cloudflare token that can edit this domain's DNS, so records can be added in one click. */
  async connectCloudflare(actor: ActorContext, organizationId: string, domainId: string, input: unknown) {
    await this.authorize(actor, organizationId);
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
    const domain = await this.load(organizationId, domainId);
    await this.domainService.assertNameAvailable(domain.name, domain.id);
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
    const pending = view.records.some((record) => record.state !== "ok");
    if (!pending && view.services.receiving?.reason !== "cloudflareRoutingOff") {
      return { status: "done" as const, applied: 0, view: await this.check(actor, organizationId, domainId) };
    }

    const service = await this.cloudflareDns(domain, view.connections);
    if (!service) throw new ValidationError("Connect Cloudflare to add the records automatically");

    let zone: { id: string; name: string } | null;
    try {
      zone = await service.findZone(domain.name);
    } catch (error) {
      throw new ValidationError(vendorMessage(error));
    }
    if (!zone) return { status: "zoneNotFound" as const, view };
    // The DNS diff reconciles entire MX sets at each name, including hosts already present.
    const desired = view.records.map((record) => ({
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
    await this.domainService.assertNameAvailable(domain.name, domain.id);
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

  private async saveLinks(
    actor: ActorContext, organizationId: string, domainId: string,
    links: z.infer<typeof domainLinkInputSchema>,
  ) {
    await this.db.transaction(async (tx) => {
      // Provider updates and archiving take the same lock before inspecting links.
      const [org] = await tx.select({ id: organization.id }).from(organization)
        .where(eq(organization.id, organizationId)).for("update");
      if (!org) throw new NotFoundError();
      await this.authz.requireOrganization(actor, organizationId, managers, "domains:manage", tx);
      const [row] = await tx.select().from(domains).where(this.scope(organizationId, domainId)).for("update");
      if (!row) throw new NotFoundError();
      await this.domainService.assertNameAvailable(row.name, row.id, tx);
      await this.requireCapability(tx, organizationId, links.receiving, "receive");
      await this.requireCapability(tx, organizationId, links.sending, "send");
      await tx.update(domains).set({
        receiveProviderId: links.receiving,
        sendProviderId: links.sending,
        updatedAt: new Date(),
      }).where(this.scope(organizationId, domainId));
    });
  }

  private async requireCapability(tx: Transaction, organizationId: string, providerId: string | null | undefined, role: ProviderRole) {
    if (!providerId) return;
    const [row] = await tx.select({ capabilities: providerConnections.capabilities }).from(providerConnections).where(and(
      eq(providerConnections.organizationId, organizationId), eq(providerConnections.id, providerId),
      eq(providerConnections.enabled, true), isNull(providerConnections.archivedAt),
    ));
    if (row?.capabilities[role] !== true) throw new ValidationError("Select an enabled provider with the required capability");
  }

  // ---- computation -------------------------------------------------------

  private async compute(organizationId: string, domain: DomainRow, prepare: boolean, routing?: CloudflareRouting): Promise<DomainSetupView> {
    const name = domain.name;
    await this.domainService.assertNameAvailable(name, domain.id);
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

    const find = (id: string | null) => connections.find((connection) => connection.id === id) ?? null;
    const receiving = find(domain.receiveProviderId);
    const sending = find(domain.sendProviderId);
    const services: DomainSetupView["services"] = { receiving: null, sending: null };

    for (const [role, connection] of [["receive", receiving], ["send", sending]] as const) {
      if (!connection) continue;
      const link: ServiceLink = { role, id: connection.id, name: connection.name, driver: connection.driver, status: "ready" };
      try {
        const resendWanted = { sending: sending?.id === connection.id, receiving: receiving?.id === connection.id };
        await this.planService(organizationId, domain, connection, link, add, live, prepare, resendWanted, routing);
      } catch (error) {
        link.status = "error";
        link.reason = "vendorError";
        link.message = vendorMessage(error);
      }
      services[role === "receive" ? "receiving" : "sending"] = link;
    }

    if (sending) {
      const existing = (await live.txt(`_dmarc.${name}`)).filter(isDmarc);
      add({ purpose: "dmarc", provider: null, type: "TXT", name: `_dmarc.${name}`, value: existing[0] ?? dmarcBaseline, optional: true });
    }

    const records = await Promise.all(planned.map((record) => this.evaluate(record, name, live, planned)));
    const ownershipLive = records.some((record) => record.purpose === "ownership" && record.state === "ok");
    const automation = await this.automationFor(domain, dnsHost, connections);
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
    live: Lookups, prepare: boolean, resendWanted: { sending: boolean; receiving: boolean }, routing?: CloudflareRouting,
  ) {
    const inbound = link.role === "receive";
    if (!connection.enabled) throw new ValidationError("This provider is disabled");
    if (connection.driver === "cloudflare" && !inbound) {
      link.status = "info";
      link.reason = "cloudflareManagesSending";
      return;
    }
    const { fields } = await this.providers.getRuntimeConnection(organizationId, connection.id, link.role);
    const purposeFor = (type: string, name: string): SetupRecordPurpose =>
      type === "MX" && name === domain.name ? "receiving" : name.includes("._domainkey.") ? "signing" : "senderPolicy";

    switch (connection.driver) {
      case "cloudflare": {
        const { apiToken, accountId } = fields;
        if (!apiToken || !accountId) {
          // Manually deployed Workers need only a webhook secret. Operators manage their zone rules.
          if (!(await live.mx(domain.name)).some(({ exchange }) => clean(exchange).endsWith(".mx.cloudflare.net"))) {
            link.status = "action";
            link.reason = "cloudflareRoutingOff";
          }
          return;
        }
        const client = new CloudflareSetupClient(apiToken, this.options.fetch);
        const zone = (await client.listZones()).find((entry) => entry.accountId === accountId && entry.name === domain.name);
        if (!zone) throw new ValidationError("This domain needs a zone in the provider's Cloudflare account");
        const worker = fields.workerName ?? cloudflareWorkerName(connection.id);
        const plan = await client.plan(zone, worker);
        if (plan.missingPermissions.length) throw new ValidationError("This Cloudflare token lacks the permissions needed to configure Email Routing");
        for (const record of plan.requiredRecords) {
          if (record.type !== "MX" && record.type !== "TXT") continue;
          add({ purpose: purposeFor(record.type, record.name), provider: "cloudflare", type: record.type,
            name: record.name, value: record.content, priority: record.priority, optional: false });
        }

        const ourCatchAll = plan.catchAll?.enabled && plan.catchAll.action === "worker" && plan.catchAll.targets.includes(worker);
        const addresses = routing === "addresses" || (routing === undefined && !ourCatchAll && plan.routesAddresses);
        if (!addresses && plan.catchAllConflict && routing !== "all") {
          link.status = "action";
          link.reason = "cloudflareCatchAllConflict";
          link.message = plan.catchAll?.targets.join(", ");
          return;
        }
        if (!plan.routingEnabled && (!prepare || plan.requiresDnsConfirmation)) {
          link.status = "action";
          link.reason = "cloudflareRoutingOff";
          return;
        }
        if (prepare && !plan.routingEnabled) await client.enableRouting(plan);
        if (!routing && !ourCatchAll && !addresses) {
          link.status = "action";
          link.reason = "cloudflareRoutingChoice";
          return;
        }
        if (!prepare) return;
        if (addresses) {
          const emails = await this.addressesFor(domain);
          if (!emails.length) throw new ValidationError("Create an inbox on this domain first, or route all addresses");
          await client.routeAddresses(zone.id, worker, emails);
        } else if (!ourCatchAll) {
          await client.routeCatchAll(zone.id, worker);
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
        for (const record of found.records) {
          const purpose = purposeFor(record.type, record.name);
          if (inbound !== (purpose === "receiving")) continue;
          add({ purpose, provider: "resend", type: record.type, name: record.name, value: record.value, priority: record.priority, optional: false });
        }
        if (prepare && found.status !== "verified") await client.verify(found.id).catch(() => {});
        if (inbound && !found.receiving) {
          link.status = "action";
          link.reason = "resendReceivingOff";
        } else if (!inbound && !found.sending) {
          link.status = "action";
          link.reason = "resendSendingOff";
        } else if (found.status !== "verified" && found.status !== "partially_verified") {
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
      const listed = current.map(({ exchange, priority }) => `${priority} ${exchange}`);
      const wanted = clean(record.value);
      const ours = current.find(({ exchange }) => exchange === wanted);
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
    const { organizationId } = domain;
    const token = domain.dnsCredentials
      ? this.decryptToken(organizationId, domain.id, domain.dnsCredentials.encrypted)
      : await this.connectionToken(organizationId, domain, connections ?? await this.connections(organizationId));
    return token ? new CloudflareDnsService({
      apiToken: token, confirmationSecret: this.options.confirmationSecret, fetch: this.options.fetch,
    }) : null;
  }

  /** Finds a workspace token with access to the domain's zone or its parent zone. */
  private async connectionToken(organizationId: string, domain: DomainRow, connections: Connection[]): Promise<string | null> {
    for (const connection of connections) {
      if (!connection.enabled || connection.driver !== "cloudflare") continue;
      try {
        const { fields } = await this.providers.readConnectionSettings(organizationId, connection.id);
        if (fields.apiToken && await this.findCloudflareZone(domain.name, fields.apiToken)) return fields.apiToken;
      } catch (error) {
        if (!(error instanceof ProviderError || error instanceof AppError)) throw error;
      }
    }
    return null;
  }

  private async findCloudflareZone(domain: string, token: string) {
    const zones = await new CloudflareSetupClient(token, this.options.fetch).listZones();
    return zones.filter((zone) => domain === zone.name || domain.endsWith(`.${zone.name}`))
      .sort((a, b) => b.name.length - a.name.length)[0];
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

  private authorize(actor: ActorContext, organizationId: string) {
    return this.authz.requireOrganization(actor, organizationId, managers, "domains:manage");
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
