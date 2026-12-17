import { randomBytes } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { domainToASCII } from "node:url";
import { domainDnsRecords, domains, inboxAliases, inboxes, type Db } from "@openagentinbox/db";
import type { CloudflareDnsRecord, CloudflareDnsService } from "@openagentinbox/providers";
import { ConflictError, ForbiddenError, NotFoundError, orgRoleSchema, ValidationError, type ActorContext } from "@openagentinbox/shared";
import { and, eq, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import { domainRestriction, requireAllowedDomain, type AuthzService } from "./authz";

const managers = ["owner", "admin"] as const;
const notSetupRecord = sql`coalesce(${domainDnsRecords.details}->>'source', '') <> 'setup'`;
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const underscoreLabel = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/;
const domainRegistered = "Domain is already registered";

export class DomainDnsUnavailableError extends ConflictError {
  constructor() {
    super("DNS lookup is temporarily unavailable");
  }
}

const domainName = z.string().trim().max(253).transform((value) => domainToASCII(value).replace(/\.$/, "").toLowerCase())
  .refine((value) => {
    const labels = value.split(".");
    return value.length <= 253 && labels.length > 1 && !/^\d+$/.test(labels.at(-1) ?? "")
      && labels.every((label) => dnsLabel.test(label));
  });

/** CNAME targets (such as DKIM delegations) may contain underscores in non-TLD labels. */
const cnameTarget = z.string().trim().max(253).transform((value) => domainToASCII(value).replace(/\.$/, "").toLowerCase())
  .refine((value) => {
    const labels = value.split(".");
    const tld = labels.at(-1) ?? "";
    return value.length <= 253 && labels.length > 1 && !/^\d+$/.test(tld) && dnsLabel.test(tld)
      && labels.slice(0, -1).every((label) => underscoreLabel.test(label));
  });

const txtContent = z.string().trim().min(1).max(2_048)
  .transform((value) => value.replace(/^"|"$/g, "").trim())
  .refine((value) => value.length >= 1 && /^[^\r\n]+$/.test(value));

const mxRecord = z.strictObject({ exchange: domainName, priority: z.number().int().min(0).max(65_535) });
const mxRecords = z.array(mxRecord).max(10).refine((records) => new Set(records.map(({ exchange }) => exchange)).size === records.length);

const dnsRecordCommon = {
  name: z.string().trim().min(1).max(254),
  ttl: z.number().int().min(1).max(86_400).optional(),
};

const dnsRecordItemSchema = z.discriminatedUnion("type", [
  z.strictObject({ ...dnsRecordCommon, type: z.literal("MX"), content: domainName, priority: mxRecord.shape.priority }),
  z.strictObject({ ...dnsRecordCommon, type: z.literal("TXT"), content: txtContent }),
  z.strictObject({ ...dnsRecordCommon, type: z.literal("CNAME"), content: cnameTarget }),
]);

export const domainDnsRecordsInputSchema = z.array(dnsRecordItemSchema).min(1).max(40);
export const createDomainSchema = z.strictObject({
  name: domainName,
  mxRecords: mxRecords.optional(),
  dnsRecords: domainDnsRecordsInputSchema.optional(),
});
export const updateDomainSchema = z.strictObject({
  subaddressing: z.boolean().optional(),
  mxRecords: mxRecords.optional(),
  dnsRecords: z.array(dnsRecordItemSchema).max(40).optional(),
}).refine((input) => input.subaddressing !== undefined || input.mxRecords !== undefined || input.dnsRecords !== undefined, {
  message: "Provide subaddressing, mxRecords or dnsRecords",
});

type Domain = typeof domains.$inferSelect;
export type PublicDomain = Omit<Domain, "dnsCredentials" | "setupCheckedAt" | "setupDetails"> & { dnsConnected: boolean; providerId: string | null };

/** Domain fields that are safe to return. Stored DNS credentials never leave the server. */
export function publicDomain({ dnsCredentials, setupDetails: _setupDetails, setupCheckedAt: _setupCheckedAt, ...domain }: Domain): PublicDomain {
  const { receiveProviderId, sendProviderId } = domain;
  const split = receiveProviderId && sendProviderId && receiveProviderId !== sendProviderId;
  return { ...domain, providerId: split ? null : receiveProviderId ?? sendProviderId, dnsConnected: Boolean(dnsCredentials) };
}
type RecordRow = typeof domainDnsRecords.$inferSelect;
type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type DomainDnsResolver = Pick<Resolver, "resolveTxt" | "resolveMx"> & Partial<Pick<Resolver, "resolveCname">>;
export type DomainServiceOptions = {
  dns?: DomainDnsResolver;
  zoneOwnership?: (domain: Domain) => Promise<boolean | undefined>;
  cloudflare?: (domain: Domain) => Promise<Pick<CloudflareDnsService, "findZone" | "preview" | "apply"> | null>;
};

function parseInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new ValidationError("Invalid domain settings");
  return result.data;
}

function ownerRecordName(domain: string): string {
  return `_openagentinbox.${domain}`;
}

function isSpfValue(value: string): boolean {
  return /^v=spf1(?:\s|$)/i.test(value.trim());
}

function normalizeSpf(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function normalizeDmarc(value: string): string {
  return value
    .trim()
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const idx = part.indexOf("=");
      if (idx === -1) return part.toLowerCase();
      const key = part.slice(0, idx).trim().toLowerCase();
      const val = part.slice(idx + 1).trim();
      return `${key}=${key === "v" ? val.toUpperCase() : val.toLowerCase()}`;
    })
    .join("; ");
}

function normalizeDkimTxt(value: string): string {
  return value.replace(/\s+/g, "").replace(/;+$/, "");
}

function isMissingDns(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error
    && (error.code === "ENOTFOUND" || error.code === "ENODATA");
}

async function resolveRecords<T>(operation: Promise<T[]>): Promise<T[]> {
  try {
    return await operation;
  } catch (error) {
    if (isMissingDns(error)) return [];
    throw new DomainDnsUnavailableError();
  }
}

export class DomainService {
  private readonly dns: DomainDnsResolver;

  constructor(private readonly db: Db, private readonly authz: AuthzService, private readonly options: DomainServiceOptions = {}) {
    this.dns = options.dns ?? new Resolver({ timeout: 3_000, tries: 2 });
  }

  async list(actor: ActorContext, organizationId: string) {
    await this.authz.requireOrganization(actor, organizationId, managers, "domains:manage");
    const rows = await this.db.select().from(domains).where(and(
      eq(domains.organizationId, organizationId), domainRestriction(actor, domains.id),
    )).orderBy(domains.name, domains.id);
    return rows.map(publicDomain);
  }

  async listVerifiedDomainOptions(actor: ActorContext, organizationId: string) {
    await this.authz.requireOrganization(actor, organizationId, orgRoleSchema.options);
    return this.db.select({ id: domains.id, name: domains.name }).from(domains).where(and(
      eq(domains.organizationId, organizationId), eq(domains.status, "verified"), domainRestriction(actor, domains.id),
    )).orderBy(domains.name, domains.id);
  }

  async get(actor: ActorContext, organizationId: string, domainId: string) {
    await this.authz.requireDomainManagement(actor, organizationId, domainId);
    return { ...publicDomain(await this.load(organizationId, domainId)), dnsRecords: await this.records(this.db, domainId) };
  }

  async create(actor: ActorContext, organizationId: string, input: z.input<typeof createDomainSchema>, cloudflare = false) {
    await this.authz.requireDomainManagement(actor, organizationId, undefined);
    const settings = parseInput(createDomainSchema, input);
    const scopedCustom = settings.dnsRecords ? this.validateManagedRecords(settings.name, settings.dnsRecords) : [];
    return this.db.transaction(async (tx) => {
      await this.authz.requireDomainManagement(actor, organizationId, undefined, tx);
      await this.lockDomainName(tx, settings.name);
      const [domain] = await tx.insert(domains).values({ organizationId, name: settings.name }).onConflictDoNothing().returning();
      if (!domain) throw new ConflictError(domainRegistered);
      if (!cloudflare) await this.createOwnershipRecord(tx, domain);
      if (scopedCustom.length > 0) {
        await this.saveManagedRecords(tx, domain, scopedCustom);
      } else {
        await this.saveMxRecords(tx, domain, settings.mxRecords ?? []);
      }
      return { ...publicDomain(domain), dnsRecords: await this.records(tx, domain.id) };
    });
  }

  async createOwnershipRecord(tx: Transaction, domain: Domain) {
    await tx.insert(domainDnsRecords).values({
      domainId: domain.id, type: "TXT", name: ownerRecordName(domain.name),
      value: `openagentinbox-verification=${randomBytes(24).toString("base64url")}`,
    });
  }

  async update(actor: ActorContext, organizationId: string, domainId: string, input: z.input<typeof updateDomainSchema>) {
    await this.authz.requireDomainManagement(actor, organizationId, domainId);
    const settings = parseInput(updateDomainSchema, input);
    return this.db.transaction(async (tx) => {
      await this.authz.requireDomainManagement(actor, organizationId, domainId, tx);
      const domain = await this.lock(tx, organizationId, domainId);
      if (settings.dnsRecords !== undefined) {
        const scoped = this.validateManagedRecords(domain.name, settings.dnsRecords);
        // Preserve the ownership TXT record and records guided setup manages while replacing user-managed records.
        await tx.delete(domainDnsRecords).where(and(
          eq(domainDnsRecords.domainId, domainId),
          or(ne(domainDnsRecords.type, "TXT"), ne(domainDnsRecords.name, ownerRecordName(domain.name))),
          notSetupRecord,
        ));
        await this.saveManagedRecords(tx, domain, scoped);
      } else if (settings.mxRecords !== undefined) {
        await tx.delete(domainDnsRecords).where(and(eq(domainDnsRecords.domainId, domainId), eq(domainDnsRecords.type, "MX"), notSetupRecord));
        await this.saveMxRecords(tx, domain, settings.mxRecords);
      }
      const [updated] = await tx.update(domains).set({ subaddressing: settings.subaddressing, updatedAt: new Date() })
        .where(this.scope(organizationId, domainId)).returning();
      if (!updated) throw new NotFoundError();
      return { ...publicDomain(updated), dnsRecords: await this.records(tx, domainId) };
    });
  }

  async remove(actor: ActorContext, organizationId: string, domainId: string): Promise<void> {
    await this.authz.requireDomainManagement(actor, organizationId, domainId);
    await this.db.transaction(async (tx) => {
      await this.authz.requireDomainManagement(actor, organizationId, domainId, tx);
      await this.lock(tx, organizationId, domainId);
      const [inbox, alias] = await Promise.all([
        tx.select({ id: inboxes.id }).from(inboxes).where(and(
          eq(inboxes.organizationId, organizationId), eq(inboxes.domainId, domainId),
        )).limit(1),
        tx.select({ id: inboxAliases.id }).from(inboxAliases).where(and(
          eq(inboxAliases.organizationId, organizationId), eq(inboxAliases.domainId, domainId),
        )).limit(1),
      ]);
      if (inbox.length || alias.length) throw new ConflictError("Domain still has inboxes");
      await tx.delete(domains).where(this.scope(organizationId, domainId));
    });
  }

  async verify(actor: ActorContext, organizationId: string, domainId: string) {
    await this.authz.requireDomainManagement(actor, organizationId, domainId);
    const domain = await this.load(organizationId, domainId);
    await this.assertNameAvailable(domain.name, domain.id);
    return this.verifyDomain(domain, actor, await this.options.zoneOwnership?.(domain));
  }

  /** The zone result belongs to this exact pair of linked providers. Check again under the domain lock. */
  async verifyForSetup(
    domain: Domain, actor: ActorContext | undefined, zoneOwnership: boolean | undefined,
    finish?: (tx: Transaction, domain: Domain) => Promise<void>,
  ) {
    if (actor) requireAllowedDomain(actor, domain.id);
    return this.verifyDomain(domain, actor, zoneOwnership, finish, !finish && zoneOwnership !== undefined);
  }

  private async verifyDomain(
    domain: Domain, actor: ActorContext | undefined, zoneOwnership: boolean | undefined,
    finish?: (tx: Transaction, domain: Domain) => Promise<void>, zoneOnly = false,
  ) {
    const { organizationId, id: domainId } = domain;
    const existing = zoneOnly ? [] : await this.records(this.db, domainId);
    const txtNames = [...new Set(existing.filter((r) => r.type === "TXT"
      && (zoneOwnership === undefined || r.name !== ownerRecordName(domain.name))).map((r) => r.name))];
    const mxNames = [...new Set([
      ...(zoneOnly ? [] : [domain.name]),
      ...existing.filter((r) => r.type === "MX").map((r) => r.name),
    ])];
    const cnameNames = [...new Set(existing.filter((r) => r.type === "CNAME").map((r) => r.name))];

    const [txtEntries, mxEntries, cnameEntries] = await Promise.all([
      Promise.all(txtNames.map(async (name) => {
        const raw = await resolveRecords(this.dns.resolveTxt(name));
        return [name, raw.map((chunks) => chunks.join(""))] as const;
      })),
      Promise.all(mxNames.map(async (name) => {
        const raw = await resolveRecords(this.dns.resolveMx(name));
        return [name, raw.map(({ exchange, priority }) => ({
          exchange: exchange.toLowerCase().replace(/\.$/, ""), priority,
        }))] as const;
      })),
      Promise.all(cnameNames.map(async (name) => {
        if (!this.dns.resolveCname) return [name, [] as string[]] as const;
        const raw = await resolveRecords(this.dns.resolveCname(name));
        return [name, raw.map((target) => target.toLowerCase().replace(/\.$/, ""))] as const;
      })),
    ]);

    const txtByName = new Map(txtEntries);
    const mxByName = new Map(mxEntries);
    const cnameByName = new Map(cnameEntries);
    const observedMx = mxByName.get(domain.name) ?? [];

    return this.db.transaction(async (tx) => {
      if (actor) await this.authz.requireDomainManagement(actor, organizationId, domainId, tx);
      await this.lockDomainName(tx, domain.name, domain.id);
      const current = await this.lock(tx, organizationId, domainId);
      if (current.receiveProviderId !== domain.receiveProviderId || current.sendProviderId !== domain.sendProviderId) {
        throw new ConflictError("Domain providers changed during verification");
      }
      if (zoneOwnership !== undefined) {
        await tx.delete(domainDnsRecords).where(and(eq(domainDnsRecords.domainId, domainId),
          eq(domainDnsRecords.type, "TXT"), eq(domainDnsRecords.name, ownerRecordName(domain.name))));
      }
      const expected = zoneOnly ? [] : await this.records(tx, domainId);
      const now = new Date();
      let ownershipVerified = zoneOwnership === true;
      for (const record of expected) {
        const verified = this.recordMatches(record, domain.name, txtByName, mxByName, cnameByName);
        if (record.type === "TXT" && record.name === ownerRecordName(domain.name) && verified) ownershipVerified = true;
        await tx.update(domainDnsRecords).set({ status: verified ? "verified" : "failed", updatedAt: now })
          .where(and(eq(domainDnsRecords.domainId, domainId), eq(domainDnsRecords.id, record.id)));
      }
      const [updated] = await tx.update(domains).set({
        setupDetails: zoneOwnership !== undefined ? sql`${domains.setupDetails} - 'manual'` : undefined,
        status: ownershipVerified ? "verified" : "failed", lastVerifiedAt: now, updatedAt: now,
      }).where(this.scope(organizationId, domainId)).returning();
      if (!updated) throw new NotFoundError();
      await finish?.(tx, updated);
      return { ...publicDomain(updated), dnsRecords: await this.records(tx, domainId), observedMx };
    });
  }

  async detectCloudflareZone(actor: ActorContext, organizationId: string, domainId: string) {
    await this.authz.requireDomainManagement(actor, organizationId, domainId);
    const domain = await this.load(organizationId, domainId);
    await this.assertNameAvailable(domain.name, domain.id);
    await this.requireDomainOwnership(domain);
    const zone = await (await this.cloudflare(domain)).findZone(domain.name);
    await this.db.update(domains).set({ cloudflareZoneId: zone?.id ?? null, updatedAt: new Date() })
      .where(this.scope(organizationId, domainId));
    return zone;
  }

  async previewCloudflare(
    actor: ActorContext, organizationId: string, domainId: string, input: z.input<typeof domainDnsRecordsInputSchema>,
  ) {
    await this.authz.requireDomainManagement(actor, organizationId, domainId);
    const domain = await this.load(organizationId, domainId);
    const records = this.scopedRecords(domain.name, input);
    const { service, zone } = await this.zoneForChanges(domain);
    return service.preview(zone.id, records);
  }

  async applyCloudflare(
    actor: ActorContext, organizationId: string, domainId: string, input: z.input<typeof domainDnsRecordsInputSchema>,
    confirmationToken?: string, previewExpiresAt?: string,
  ) {
    await this.authz.requireDomainManagement(actor, organizationId, domainId);
    const domain = await this.load(organizationId, domainId);
    const records = this.scopedRecords(domain.name, input);
    const { service, zone } = await this.zoneForChanges(domain);
    const preview = await service.preview(zone.id, records);
    if (preview.requiresConfirmation !== Boolean(confirmationToken)
      || (confirmationToken && !z.iso.datetime().safeParse(previewExpiresAt).success)) {
      throw new ConflictError("Review and confirm the current Cloudflare MX or SPF changes");
    }
    await this.authz.requireDomainManagement(actor, organizationId, domainId);
    await this.assertNameAvailable(domain.name, domain.id);
    const current = await this.load(organizationId, domainId);
    if (current.receiveProviderId !== domain.receiveProviderId || current.sendProviderId !== domain.sendProviderId) {
      throw new ConflictError("Domain providers changed during setup");
    }
    // The provider verifies the signed expiry and the exact changes against live DNS again before applying.
    return service.apply({ ...preview, expiresAt: previewExpiresAt ?? preview.expiresAt }, confirmationToken);
  }

  private normalizeRecordItem(domain: string, record: z.output<typeof dnsRecordItemSchema>): CloudflareDnsRecord {
    let name = record.name.toLowerCase().replace(/\.$/, "");
    if (name === "@") name = domain;
    else if (!name.includes(".") || !name.endsWith(`.${domain}`) && name !== domain) {
      // Allow relative subdomain labels like "_dmarc", "send", or "resend._domainkey" as well as full FQDNs.
      if (!name.includes(".") || name.split(".").every((part) => underscoreLabel.test(part)) && !name.endsWith(`.${domain}`)) {
        // Distinguish relative sub-labels (e.g. "s1._domainkey") from an unrelated FQDN by checking if it starts with
        // a well-known mail prefix or single label; unrelated FQDNs ending in another TLD are still rejected below.
        if (!name.includes(".") || name.endsWith("._domainkey") || name.startsWith("_")) {
          name = `${name}.${domain}`;
        }
      }
    }
    if ((name !== domain && !name.endsWith(`.${domain}`)) || name.length > 253
      || !name.split(".").every((part) => underscoreLabel.test(part))) {
      throw new ValidationError("DNS record must belong to this domain");
    }
    if (record.type === "CNAME" && name === domain) {
      throw new ValidationError("CNAME records cannot be placed at the domain apex");
    }
    return { ...record, name };
  }

  private scopedRecords(domain: string, input: z.input<typeof domainDnsRecordsInputSchema>): CloudflareDnsRecord[] {
    return parseInput(domainDnsRecordsInputSchema, input).map((record) => this.normalizeRecordItem(domain, record));
  }

  private validateManagedRecords(domain: string, records: z.output<typeof dnsRecordItemSchema>[]): CloudflareDnsRecord[] {
    const owner = ownerRecordName(domain);
    const normalized = records
      .map((record) => this.normalizeRecordItem(domain, record))
      .filter((record) => !(record.type === "TXT" && record.name === owner));

    const seen = new Set<string>();
    const spfNames = new Set<string>();
    for (const record of normalized) {
      const key = `${record.type}\0${record.name}\0${record.content}`;
      if (seen.has(key)) throw new ValidationError("Duplicate DNS record");
      seen.add(key);
      if (record.type === "TXT" && isSpfValue(record.content)) {
        if (spfNames.has(record.name)) {
          throw new ValidationError("Only one SPF record is allowed per DNS name");
        }
        spfNames.add(record.name);
      }
    }
    return normalized;
  }

  private async zoneForChanges(domain: Domain) {
    await this.assertNameAvailable(domain.name, domain.id);
    if (domain.status === "verified") await this.requireDomainOwnership(domain);
    const service = await this.cloudflare(domain);
    const zone = await service.findZone(domain.name);
    if (!zone) throw new NotFoundError("Cloudflare zone unavailable");
    return { service, zone };
  }

  private async requireDomainOwnership(domain: Domain) {
    const ownedRecord = (await this.records(this.db, domain.id)).find((record) => record.type === "TXT" && record.name === ownerRecordName(domain.name));
    if (domain.status !== "verified" || !ownedRecord) throw new ForbiddenError("Verify domain ownership before changing DNS");
    const txt = await resolveRecords(this.dns.resolveTxt(ownedRecord.name));
    if (!txt.some((chunks) => chunks.join("") === ownedRecord.value)) throw new ForbiddenError("Domain ownership record is missing");
  }

  private async cloudflare(domain: Domain) {
    const service = await this.options.cloudflare?.(domain);
    if (!service) throw new ConflictError("Cloudflare DNS access is unavailable");
    return service;
  }

  private scope(organizationId: string, domainId: string) {
    return and(eq(domains.organizationId, organizationId), eq(domains.id, domainId));
  }

  private async load(organizationId: string, domainId: string): Promise<Domain> {
    const [row] = await this.db.select().from(domains).where(this.scope(organizationId, domainId));
    if (!row) throw new NotFoundError();
    return row;
  }

  private async lockDomainName(tx: Transaction, name: string, exceptId?: string) {
    // A verified name is reserved platform-wide. Serialize creation and verification for this name.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`domain:${name}`}, 0))`);
    await this.assertNameAvailable(name, exceptId, tx);
  }

  async assertNameAvailable(name: string, exceptId?: string, reader: Pick<Db, "select"> = this.db) {
    const [verified] = await reader.select({ id: domains.id }).from(domains).where(and(
      eq(sql`lower(${domains.name})`, name),
      eq(domains.status, "verified"),
      exceptId ? ne(domains.id, exceptId) : undefined,
    )).limit(1);
    if (verified) throw new ConflictError(domainRegistered);
  }

  private async lock(tx: Transaction, organizationId: string, domainId: string): Promise<Domain> {
    const [row] = await tx.select().from(domains).where(this.scope(organizationId, domainId)).for("update");
    if (!row) throw new NotFoundError();
    return row;
  }

  private async records(db: Pick<Db, "select">, domainId: string) {
    const records = await db.select().from(domainDnsRecords).where(eq(domainDnsRecords.domainId, domainId))
      .orderBy(domainDnsRecords.type, domainDnsRecords.name, domainDnsRecords.value);
    return records.map((record) => ({
      ...record,
      details: {
        ...(typeof record.details.priority === "number" ? { priority: record.details.priority } : {}),
        ...(typeof record.details.purpose === "string" ? { purpose: record.details.purpose } : {}),
        ...(record.details.source === "setup" ? { source: "setup" as const } : {}),
      } as { priority?: number; purpose?: string; source?: "setup" },
    }));
  }

  private async saveMxRecords(tx: Transaction, domain: Domain, records: z.output<typeof mxRecords>) {
    if (!records.length) return;
    await tx.insert(domainDnsRecords).values(records.map(({ exchange, priority }) => ({
      domainId: domain.id, type: "MX", name: domain.name, value: exchange, details: { priority },
    })));
  }

  private async saveManagedRecords(tx: Transaction, domain: Domain, records: CloudflareDnsRecord[]) {
    if (!records.length) return;
    // Records guided setup already manages are kept as they are.
    await tx.insert(domainDnsRecords).values(records.map((record) => ({
      domainId: domain.id,
      type: record.type,
      name: record.name,
      value: record.content,
      details: record.type === "MX" && typeof record.priority === "number" ? { priority: record.priority } : {},
    }))).onConflictDoNothing();
  }

  private recordMatches(
    record: RecordRow,
    domain: string,
    txtByName: Map<string, string[]>,
    mxByName: Map<string, { exchange: string; priority: number }[]>,
    cnameByName: Map<string, string[]>,
  ) {
    if (record.type === "TXT") {
      const values = txtByName.get(record.name) ?? [];
      if (record.name === ownerRecordName(domain)) {
        return values.includes(record.value);
      }
      if (isSpfValue(record.value)) {
        // RFC 7208 §3.2: publishing multiple v=spf1 records at the same name yields PermError.
        const spfRecords = values.filter(isSpfValue);
        return spfRecords.length === 1 && normalizeSpf(spfRecords[0]!) === normalizeSpf(record.value);
      }
      if (record.name === `_dmarc.${domain}`) {
        const expected = normalizeDmarc(record.value);
        return values.some((value) => normalizeDmarc(value) === expected);
      }
      if (record.name.includes("._domainkey.")) {
        const expected = normalizeDkimTxt(record.value);
        return values.some((value) => normalizeDkimTxt(value) === expected);
      }
      return values.some((value) => value.trim() === record.value.trim());
    }
    if (record.type === "MX") {
      const observed = mxByName.get(record.name) ?? [];
      return observed.some(({ exchange, priority }) => exchange === record.value && priority === record.details.priority);
    }
    if (record.type === "CNAME") {
      const observed = cnameByName.get(record.name) ?? [];
      return observed.includes(record.value.toLowerCase().replace(/\.$/, ""));
    }
    return false;
  }
}
