import { createHmac, timingSafeEqual } from "node:crypto";
import { domainToASCII } from "node:url";
import { ConflictError, ValidationError } from "@openagentinbox/shared";
import { cloudflareApi } from "./cloudflare";
import { parseObject, ProviderError, textField, type ProviderFetch } from "./common";

export type CloudflareDnsRecord = { type: "MX" | "TXT" | "CNAME"; name: string; content: string; ttl?: number; priority?: number };
export type ExistingDnsRecord = CloudflareDnsRecord & { id: string; modifiedAt?: string };
export type CloudflareDnsChange = { vendorManaged?: boolean } & (
  | { action: "create"; after: CloudflareDnsRecord }
  | { action: "update"; before: ExistingDnsRecord; after: CloudflareDnsRecord }
  | { action: "delete"; before: ExistingDnsRecord }
);

export type CloudflareDnsPreview = {
  zoneId: string;
  /** Bind a zone-wide routing change to this review, even when DNS needs no edits. */
  enableSubaddressing?: { domainId: string; providerId: string };
  changes: CloudflareDnsChange[];
  desiredRecords: CloudflareDnsRecord[];
  requiresConfirmation: boolean;
  confirmationToken?: string;
  expiresAt: string;
};

function normalizedName(value: string): string {
  const name = domainToASCII(value.toLowerCase().replace(/\.$/, ""));
  if (name.length > 253 || !/^(?:[a-z\d_](?:[a-z\d_-]{0,61}[a-z\d_])?\.)+[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(name)) {
    throw new ValidationError("Invalid DNS name");
  }
  return name;
}

function identifier(value: string): string {
  if (!/^[A-Za-z\d_-]{1,64}$/.test(value)) throw new ValidationError("Invalid Cloudflare identifier");
  return value;
}

function cleanTxt(value: string): string {
  return value.replace(/^"|"$/g, "");
}

function normalize(record: CloudflareDnsRecord): CloudflareDnsRecord {
  if (!["MX", "TXT", "CNAME"].includes(record.type) || typeof record.content !== "string") {
    throw new ValidationError("Unsupported DNS record type");
  }
  const content = record.type === "TXT" ? cleanTxt(record.content.trim())
    : record.type === "MX" && record.content === "." ? "." : normalizedName(record.content);
  if (content.length === 0 || content.length > 4096 || /[\r\n\0]/.test(content)) throw new ValidationError("Invalid DNS record content");
  const ttl = record.ttl;
  if (ttl !== undefined && (!Number.isInteger(ttl) || (ttl !== 1 && (ttl < 30 || ttl > 86400)))) {
    throw new ValidationError("Invalid DNS TTL");
  }
  const priority = record.type === "MX" ? record.priority : undefined;
  if (record.type === "MX" && (priority === undefined || !Number.isInteger(priority) || priority < 0 || priority > 65_535)) {
    throw new ValidationError("MX record requires a valid priority");
  }
  return { type: record.type, name: normalizedName(record.name), content, ttl, priority };
}

function existing(value: unknown): ExistingDnsRecord | null {
  const record = parseObject(value);
  if (record.type !== "MX" && record.type !== "TXT" && record.type !== "CNAME") return null;
  const name = textField(record.name);
  const content = textField(record.content);
  const id = textField(record.id);
  if (!name || !content || !id) throw new ProviderError("Cloudflare returned an invalid DNS record", "temporary");
  const fields = { type: record.type, name, content, ttl: typeof record.ttl === "number" ? record.ttl : undefined,
    priority: typeof record.priority === "number" ? record.priority : undefined } satisfies CloudflareDnsRecord;
  return { ...normalize(fields), id: identifier(id), modifiedAt: textField(record.modified_on) };
}

function spf(record: CloudflareDnsRecord): boolean {
  return record.type === "TXT" && /^v=spf1(?:\s|$)/i.test(record.content);
}

function group(record: CloudflareDnsRecord): string {
  if (spf(record)) return `${record.name}:spf`;
  if (record.type === "MX") return `${record.name}:mx`;
  if (record.name.startsWith("_dmarc.")) return `${record.name}:dmarc`;
  if (record.name.includes("._domainkey.")) return `${record.name}:dkim`;
  return `${record.name}:${record.type}:${record.type === "TXT" ? record.content : ""}`;
}

function matches(before: ExistingDnsRecord, after: CloudflareDnsRecord): boolean {
  return before.type === after.type && before.name === after.name && before.content === after.content
    && before.priority === after.priority && (after.ttl === undefined || before.ttl === after.ttl);
}

function diff(existingRecords: ExistingDnsRecord[], wanted: CloudflareDnsRecord[]): CloudflareDnsChange[] {
  const changes: CloudflareDnsChange[] = [];
  const wantedGroups = [...new Set(wanted.map(group))].sort();
  for (const key of wantedGroups) {
    const before = existingRecords.filter((record) => group(record) === key).sort((a, b) => a.id.localeCompare(b.id));
    const after = wanted.filter((record) => group(record) === key);
    const remaining = after.filter((record) => {
      const index = before.findIndex((candidate) => matches(candidate, record));
      if (index === -1) return true;
      before.splice(index, 1);
      return false;
    });
    for (const record of remaining) {
      const index = before.findIndex((candidate) => candidate.type === record.type);
      const [previous] = index < 0 ? [] : before.splice(index, 1);
      changes.push(previous ? { action: "update", before: previous, after: record } : { action: "create", after: record });
    }
    for (const record of before) changes.push({ action: "delete", before: record });
  }
  return changes;
}

export class CloudflareDnsService {
  constructor(private readonly options: {
    apiToken: string; confirmationSecret: string; fetch?: ProviderFetch; zone?: { id: string; name: string };
  }) {}

  async findZone(domain: string): Promise<{ id: string; name: string } | null> {
    const target = normalizedName(domain);
    const scopedZone = this.options.zone;
    if (scopedZone) return target === scopedZone.name || target.endsWith(`.${scopedZone.name}`) ? scopedZone : null;
    const parts = target.split(".");
    while (parts.length > 1) {
      const name = parts.join(".");
      const payload = await this.call(`/zones?name=${encodeURIComponent(name)}&status=active`);
      if (!Array.isArray(payload.result)) throw new ProviderError("Cloudflare returned an invalid zone list", "temporary");
      for (const item of payload.result) {
        const zone = parseObject(item);
        if (zone.name === name && typeof zone.id === "string") return { id: identifier(zone.id), name };
      }
      parts.shift();
    }
    return null;
  }

  async preview(zoneId: string, proposed: CloudflareDnsRecord[], enableSubaddressing?: CloudflareDnsPreview["enableSubaddressing"]): Promise<CloudflareDnsPreview> {
    return this.compute(zoneId, proposed, new Date(Date.now() + 300_000).toISOString(), enableSubaddressing);
  }

  async apply(preview: CloudflareDnsPreview, confirmationToken?: string, managedByRouting?: (change: CloudflareDnsChange) => boolean): Promise<{ applied: number }> {
    const expiration = Date.parse(preview.expiresAt);
    if (!Number.isFinite(expiration) || expiration < Date.now() || expiration > Date.now() + 300_000) {
      throw new ConflictError("Cloudflare DNS preview expired");
    }
    const actual = await this.compute(preview.zoneId, preview.desiredRecords, preview.expiresAt, preview.enableSubaddressing);
    if (JSON.stringify(actual.changes) !== JSON.stringify(preview.changes)) throw new ConflictError("Cloudflare DNS records changed");
    if (actual.requiresConfirmation && (!actual.confirmationToken || typeof confirmationToken !== "string"
      || !safeEqual(actual.confirmationToken, confirmationToken))) {
      throw new ConflictError("Cloudflare MX or SPF changes require explicit confirmation");
    }
    // Validate the full preview before deferring vendor-managed additions to Email Routing.
    const changes = managedByRouting ? actual.changes.filter((change) => !managedByRouting(change)) : actual.changes;
    if (!changes.length) return { applied: 0 };
    const request = {
      deletes: changes.flatMap((entry) => entry.action === "delete" ? [{ id: entry.before.id }] : []),
      patches: changes.flatMap((entry) => entry.action === "update" ? [{ id: entry.before.id, ...entry.after }] : []),
      posts: changes.flatMap((entry) => entry.action === "create" ? [{ ...entry.after, ttl: entry.after.ttl ?? 1 }] : []),
    };
    await this.call(`/zones/${actual.zoneId}/dns_records/batch`, { method: "POST", body: JSON.stringify(request) });
    return { applied: changes.length };
  }

  private async compute(zoneId: string, proposed: CloudflareDnsRecord[], expiresAt: string,
    enableSubaddressing?: CloudflareDnsPreview["enableSubaddressing"]): Promise<CloudflareDnsPreview> {
    identifier(zoneId);
    if (!Array.isArray(proposed) || proposed.length > 100) throw new ValidationError("Invalid proposed DNS records");
    const desiredRecords = proposed.map(normalize).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    if (new Set(desiredRecords.map((record) => JSON.stringify(record))).size !== desiredRecords.length) {
      throw new ValidationError("Duplicate desired DNS record");
    }
    const spfNames = desiredRecords.filter(spf).map((record) => record.name);
    if (new Set(spfNames).size !== spfNames.length) throw new ValidationError("Only one SPF record is allowed per DNS name");
    const names = [...new Set(desiredRecords.map((record) => record.name))];
    const current = (await Promise.all(names.map((name) => this.listAtName(zoneId, name)))).flat();
    const changes = diff(current, desiredRecords);
    const requiresConfirmation = !!enableSubaddressing || changes.some((change) => {
      const record = change.action === "create" ? change.after : change.before;
      return record.type === "MX" || spf(record);
    });
    const preview = { zoneId, changes, desiredRecords, requiresConfirmation, expiresAt, enableSubaddressing };
    return {
      ...preview,
      confirmationToken: requiresConfirmation ? createHmac("sha256", this.options.confirmationSecret)
        .update("openagentinbox/cloudflare-dns/v1\n").update(this.options.apiToken)
        .update(JSON.stringify(preview)).digest("base64url") : undefined,
    };
  }

  private async listAtName(zoneId: string, name: string): Promise<ExistingDnsRecord[]> {
    const records: ExistingDnsRecord[] = [];
    for (let page = 1; page <= 10; page++) {
      const payload = await this.call(`/zones/${zoneId}/dns_records?name.exact=${encodeURIComponent(name)}&per_page=100&page=${page}`);
      if (!Array.isArray(payload.result)) throw new ProviderError("Cloudflare returned an invalid DNS record list", "temporary");
      for (const item of payload.result) {
        const dns = existing(item);
        if (dns?.name === name) records.push(dns);
      }
      const pages = payload.result_info ? parseObject(payload.result_info).total_pages : 1;
      if (typeof pages !== "number" || page >= pages) return records;
    }
    throw new ValidationError("Cloudflare DNS record list is too large to preview");
  }

  private call(path: string, init?: RequestInit) {
    return cloudflareApi(this.options.apiToken, path, this.options.fetch, init);
  }
}

function safeEqual(left: string, right: string): boolean {
  const actual = Buffer.from(left);
  const supplied = Buffer.from(right);
  return actual.length === supplied.length && timingSafeEqual(actual, supplied);
}
