import { randomBytes } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { domainToASCII } from "node:url";
import { domainDnsRecords, domains, type Db } from "@openagentinbox/db";
import type { CloudflareDnsRecord, CloudflareDnsService } from "@openagentinbox/providers";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError, type ActorContext } from "@openagentinbox/shared";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { AuthzService } from "./authz";

const managers = ["owner", "admin"] as const;
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const domainName = z.string().trim().max(253).transform((value) => domainToASCII(value).replace(/\.$/, "").toLowerCase())
  .refine((value) => {
    const labels = value.split(".");
    return value.length <= 253 && labels.length > 1 && !/^\d+$/.test(labels.at(-1) ?? "")
      && labels.every((label) => dnsLabel.test(label));
  });
const mxRecord = z.strictObject({ exchange: domainName, priority: z.number().int().min(0).max(65_535) });
const mxRecords = z.array(mxRecord).max(10).refine((records) => new Set(records.map(({ exchange }) => exchange)).size === records.length);
const dnsRecordCommon = {
  name: z.string().trim().min(1).max(254),
  ttl: z.number().int().min(1).max(86_400).optional(),
};
export const createDomainSchema = z.strictObject({ name: domainName, mxRecords: mxRecords.optional() });
export const updateDomainSchema = z.strictObject({ mxRecords });
export const domainDnsRecordsInputSchema = z.array(z.discriminatedUnion("type", [
  z.strictObject({ ...dnsRecordCommon, type: z.literal("MX"), content: domainName, priority: mxRecord.shape.priority }),
  z.strictObject({ ...dnsRecordCommon, type: z.literal("TXT"), content: z.string().min(1).max(2_048).regex(/^[^\r\n]+$/) }),
  z.strictObject({ ...dnsRecordCommon, type: z.literal("CNAME"), content: domainName }),
])).min(1).max(40);

type Domain = typeof domains.$inferSelect;
type RecordRow = typeof domainDnsRecords.$inferSelect;
type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type DomainDnsResolver = Pick<Resolver, "resolveTxt" | "resolveMx">;
export type DomainServiceOptions = {
  dns?: DomainDnsResolver;
  cloudflare?: Pick<CloudflareDnsService, "findZone" | "preview" | "apply">;
};

function parseInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new ValidationError("Invalid domain settings");
  return result.data;
}

function ownerRecordName(domain: string): string {
  return `_openagentinbox.${domain}`;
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
    throw new ConflictError("DNS lookup is temporarily unavailable");
  }
}

export class DomainService {
  private readonly dns: DomainDnsResolver;

  constructor(private readonly db: Db, private readonly authz: AuthzService, private readonly options: DomainServiceOptions = {}) {
    this.dns = options.dns ?? new Resolver({ timeout: 3_000, tries: 2 });
  }

  async list(actor: ActorContext, organizationId: string) {
    await this.authorize(actor, organizationId);
    return this.db.select().from(domains).where(eq(domains.organizationId, organizationId)).orderBy(domains.name, domains.id);
  }

  async get(actor: ActorContext, organizationId: string, domainId: string) {
    await this.authorize(actor, organizationId);
    return { ...await this.load(organizationId, domainId), dnsRecords: await this.records(this.db, domainId) };
  }

  async create(actor: ActorContext, organizationId: string, input: z.input<typeof createDomainSchema>) {
    await this.authorize(actor, organizationId);
    const settings = parseInput(createDomainSchema, input);
    return this.db.transaction(async (tx) => {
      await this.authz.requireOrganization(actor, organizationId, managers, "domains:manage", tx);
      const [domain] = await tx.insert(domains).values({ organizationId, name: settings.name }).onConflictDoNothing().returning();
      if (!domain) throw new ConflictError("Domain is already registered");
      await tx.insert(domainDnsRecords).values({
        domainId: domain.id, type: "TXT", name: ownerRecordName(domain.name),
        value: `openagentinbox-verification=${randomBytes(24).toString("base64url")}`,
      });
      await this.saveMxRecords(tx, domain, settings.mxRecords ?? []);
      return { ...domain, dnsRecords: await this.records(tx, domain.id) };
    });
  }

  async update(actor: ActorContext, organizationId: string, domainId: string, input: z.input<typeof updateDomainSchema>) {
    await this.authorize(actor, organizationId);
    const settings = parseInput(updateDomainSchema, input);
    return this.db.transaction(async (tx) => {
      await this.authz.requireOrganization(actor, organizationId, managers, "domains:manage", tx);
      const domain = await this.lock(tx, organizationId, domainId);
      await tx.delete(domainDnsRecords).where(and(eq(domainDnsRecords.domainId, domainId), eq(domainDnsRecords.type, "MX")));
      await this.saveMxRecords(tx, domain, settings.mxRecords);
      const [updated] = await tx.update(domains).set({ updatedAt: new Date() })
        .where(this.scope(organizationId, domainId)).returning();
      if (!updated) throw new NotFoundError();
      return { ...updated, dnsRecords: await this.records(tx, domainId) };
    });
  }

  async remove(actor: ActorContext, organizationId: string, domainId: string): Promise<void> {
    await this.authorize(actor, organizationId);
    try {
      const removed = await this.db.delete(domains).where(this.scope(organizationId, domainId)).returning({ id: domains.id });
      if (!removed.length) throw new NotFoundError();
    } catch (error) {
      const cause = typeof error === "object" && error && "cause" in error ? error.cause : error;
      if (typeof cause === "object" && cause && "code" in cause && cause.code === "23503") {
        throw new ConflictError("Domain is assigned to an inbox");
      }
      throw error;
    }
  }

  async verify(actor: ActorContext, organizationId: string, domainId: string) {
    await this.authorize(actor, organizationId);
    const domain = await this.load(organizationId, domainId);
    const [txt, mx] = await Promise.all([
      resolveRecords(this.dns.resolveTxt(ownerRecordName(domain.name))),
      resolveRecords(this.dns.resolveMx(domain.name)),
    ]);
    const textValues = txt.map((chunks) => chunks.join(""));
    const observedMx = mx.map(({ exchange, priority }) => ({ exchange: exchange.toLowerCase().replace(/\.$/, ""), priority }));

    return this.db.transaction(async (tx) => {
      await this.authz.requireOrganization(actor, organizationId, managers, "domains:manage", tx);
      await this.lock(tx, organizationId, domainId);
      const expected = await this.records(tx, domainId);
      const now = new Date();
      let ownershipVerified = false;
      for (const record of expected) {
        const verified = this.recordMatches(record, domain.name, textValues, observedMx);
        if (record.type === "TXT" && record.name === ownerRecordName(domain.name) && verified) ownershipVerified = true;
        await tx.update(domainDnsRecords).set({ status: verified ? "verified" : "failed", updatedAt: now })
          .where(and(eq(domainDnsRecords.domainId, domainId), eq(domainDnsRecords.id, record.id)));
      }
      const [updated] = await tx.update(domains).set({
        status: ownershipVerified ? "verified" : "failed", lastVerifiedAt: now, updatedAt: now,
      }).where(this.scope(organizationId, domainId)).returning();
      if (!updated) throw new NotFoundError();
      return { ...updated, dnsRecords: await this.records(tx, domainId), observedMx };
    });
  }

  async detectCloudflareZone(actor: ActorContext, organizationId: string, domainId: string) {
    await this.authorize(actor, organizationId);
    const domain = await this.load(organizationId, domainId);
    await this.requireDomainOwnership(domain);
    const zone = await this.cloudflare().findZone(domain.name);
    await this.db.update(domains).set({ cloudflareZoneId: zone?.id ?? null, updatedAt: new Date() })
      .where(this.scope(organizationId, domainId));
    return zone;
  }

  async previewCloudflare(
    actor: ActorContext, organizationId: string, domainId: string, input: z.input<typeof domainDnsRecordsInputSchema>,
  ) {
    await this.authorize(actor, organizationId);
    const domain = await this.load(organizationId, domainId);
    const records = this.scopedRecords(domain.name, input);
    const zone = await this.zoneForChanges(domain);
    return this.cloudflare().preview(zone.id, records);
  }

  async applyCloudflare(
    actor: ActorContext, organizationId: string, domainId: string, input: z.input<typeof domainDnsRecordsInputSchema>,
    confirmationToken?: string, previewExpiresAt?: string,
  ) {
    const preview = await this.previewCloudflare(actor, organizationId, domainId, input);
    if (preview.requiresConfirmation !== Boolean(confirmationToken)
      || (confirmationToken && !z.iso.datetime().safeParse(previewExpiresAt).success)) {
      throw new ConflictError("Review and confirm the current Cloudflare MX or SPF changes");
    }
    await this.authorize(actor, organizationId);
    // The provider verifies the signed expiry and the exact changes against live DNS again before applying.
    return this.cloudflare().apply({ ...preview, expiresAt: previewExpiresAt ?? preview.expiresAt }, confirmationToken);
  }

  private scopedRecords(domain: string, input: z.input<typeof domainDnsRecordsInputSchema>): CloudflareDnsRecord[] {
    return parseInput(domainDnsRecordsInputSchema, input).map((record) => {
      let name = record.name.toLowerCase().replace(/\.$/, "");
      if (name === "@") name = domain;
      else if (!name.includes(".")) name = `${name}.${domain}`;
      if ((name !== domain && !name.endsWith(`.${domain}`)) || name.length > 253
        || !name.split(".").every((part) => /^[a-z0-9_][a-z0-9_-]{0,62}$/.test(part))) {
        throw new ValidationError("DNS record must belong to this domain");
      }
      return { ...record, name };
    });
  }

  private async zoneForChanges(domain: Domain) {
    await this.requireDomainOwnership(domain);
    const zone = await this.cloudflare().findZone(domain.name);
    if (!zone) throw new NotFoundError("Cloudflare zone unavailable");
    return zone;
  }

  private async requireDomainOwnership(domain: Domain) {
    const ownedRecord = (await this.records(this.db, domain.id)).find((record) => record.type === "TXT" && record.name === ownerRecordName(domain.name));
    if (domain.status !== "verified" || !ownedRecord) throw new ForbiddenError("Verify domain ownership before changing DNS");
    const txt = await resolveRecords(this.dns.resolveTxt(ownedRecord.name));
    if (!txt.some((chunks) => chunks.join("") === ownedRecord.value)) throw new ForbiddenError("Domain ownership record is missing");
  }

  private cloudflare() {
    if (!this.options.cloudflare) throw new ConflictError("Cloudflare DNS access is unavailable");
    return this.options.cloudflare;
  }

  private authorize(actor: ActorContext, organizationId: string) {
    return this.authz.requireOrganization(actor, organizationId, managers, "domains:manage");
  }

  private scope(organizationId: string, domainId: string) {
    return and(eq(domains.organizationId, organizationId), eq(domains.id, domainId));
  }

  private async load(organizationId: string, domainId: string): Promise<Domain> {
    const [row] = await this.db.select().from(domains).where(this.scope(organizationId, domainId));
    if (!row) throw new NotFoundError();
    return row;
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
      details: typeof record.details.priority === "number" ? { priority: record.details.priority } : {},
    }));
  }

  private async saveMxRecords(tx: Transaction, domain: Domain, records: z.output<typeof mxRecords>) {
    if (!records.length) return;
    await tx.insert(domainDnsRecords).values(records.map(({ exchange, priority }) => ({
      domainId: domain.id, type: "MX", name: domain.name, value: exchange, details: { priority },
    })));
  }

  private recordMatches(
    record: RecordRow, domain: string, txt: string[], mx: { exchange: string; priority: number }[],
  ) {
    if (record.type === "TXT" && record.name === ownerRecordName(domain)) return txt.includes(record.value);
    if (record.type === "MX" && record.name === domain) {
      return mx.some(({ exchange, priority }) => exchange === record.value && priority === record.details.priority);
    }
    return false;
  }
}
