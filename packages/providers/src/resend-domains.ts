import { ValidationError } from "@openagentinbox/shared";
import { normalizedDomain, parseObject, ProviderError, requestJson, textField, type ProviderFetch } from "./common";

const baseUrl = "https://api.resend.com";

export type ResendDomainRecord = { type: "MX" | "TXT" | "CNAME"; name: string; value: string; priority?: number; status?: string; purpose: string };
export type ResendDomain = {
  id: string;
  name: string;
  status: string;
  sending: boolean;
  receiving: boolean;
  records: ResendDomainRecord[];
};

/** Resend returns record names relative to the domain ("send") or fully qualified; this always returns the full name. */
function fullName(name: string, domain: string): string {
  const value = name.trim().toLowerCase().replace(/\.$/, "");
  if (!value || value === "@") return domain;
  return value === domain || value.endsWith(`.${domain}`) ? value : `${value}.${domain}`;
}

function parseRecords(value: unknown, domain: string): ResendDomainRecord[] {
  if (!Array.isArray(value)) return [];
  const records: ResendDomainRecord[] = [];
  for (const item of value) {
    const record = parseObject(item);
    const type = textField(record.type)?.toUpperCase();
    const name = textField(record.name);
    const content = textField(record.value)?.replace(/^"|"$/g, "").trim();
    if ((type !== "MX" && type !== "TXT" && type !== "CNAME") || !name || !content) continue;
    const priority = typeof record.priority === "number" ? record.priority : type === "MX" ? 10 : undefined;
    records.push({ type, name: fullName(name, domain), value: content, priority, ...(textField(record.status) ? { status: textField(record.status) } : {}), purpose: textField(record.record) ?? "" });
  }
  return records;
}

function parseDomain(value: unknown, fallbackName: string): ResendDomain {
  const domain = parseObject(value);
  const id = textField(domain.id);
  if (!id) throw new ProviderError("Resend returned a domain without an ID", "temporary");
  const name = textField(domain.name)?.toLowerCase() ?? fallbackName;
  const capabilities = domain.capabilities ? parseObject(domain.capabilities) : {};
  return {
    id,
    name,
    status: textField(domain.status) ?? "unknown",
    sending: capabilities.sending !== "disabled",
    receiving: capabilities.receiving === "enabled",
    records: parseRecords(domain.records, name),
  };
}

/** Reads and creates sending/receiving domains in a Resend account. */
export class ResendDomainsClient {
  private readonly authorization: string;

  constructor(apiKey: string, private readonly fetcher: ProviderFetch = fetch) {
    if (!/^[\x21-\x7e]{8,512}$/.test(apiKey.trim())) throw new ValidationError("This doesn't look like a Resend API key");
    this.authorization = `Bearer ${apiKey.trim()}`;
  }

  /** Finds the domain in the account, or returns null when it hasn't been added to Resend yet. */
  async find(domainInput: string): Promise<ResendDomain | null> {
    const domain = normalizedDomain(domainInput);
    const query = new URLSearchParams({ limit: "100" });
    const cursors = new Set<string>();
    for (;;) {
      const list = await this.call(`/domains?${query}`);
      if (!Array.isArray(list.data)) throw new ProviderError("Resend returned an invalid domain list", "temporary");
      const entries = list.data.map(parseObject);
      const entry = entries.find((item) => textField(item.name)?.toLowerCase() === domain);
      if (entry) {
        const id = textField(entry.id);
        if (!id) throw new ProviderError("Resend returned a domain without an ID", "temporary");
        return parseDomain(await this.call(`/domains/${encodeURIComponent(id)}`), domain);
      }
      if (list.has_more !== true) return null;
      const cursor = textField(entries.at(-1)?.id);
      if (!cursor || cursors.has(cursor)) throw new ProviderError("Resend returned an invalid domain cursor", "temporary");
      cursors.add(cursor);
      query.set("after", cursor);
    }
  }

  async create(domainInput: string, capabilities: { sending: boolean; receiving: boolean }): Promise<ResendDomain> {
    const domain = normalizedDomain(domainInput);
    if (!capabilities.sending && !capabilities.receiving) throw new ValidationError("Choose sending, receiving, or both");
    const created = await this.call("/domains", {
      method: "POST",
      body: JSON.stringify({
        name: domain,
        capabilities: { sending: capabilities.sending ? "enabled" : "disabled", receiving: capabilities.receiving ? "enabled" : "disabled" },
      }),
    });
    return parseDomain(created, domain);
  }

  async updateCapabilities(id: string, capabilities: { sending?: boolean; receiving?: boolean }): Promise<ResendDomain> {
    if (!/^[\w-]{1,128}$/.test(id)) throw new ValidationError("Invalid Resend domain");
    const path = `/domains/${encodeURIComponent(id)}`;
    await this.call(path, {
      method: "PATCH",
      body: JSON.stringify({ capabilities: {
        sending: capabilities.sending === undefined ? undefined : capabilities.sending ? "enabled" : "disabled",
        receiving: capabilities.receiving === undefined ? undefined : capabilities.receiving ? "enabled" : "disabled",
      } }),
    });
    // PATCH only returns the ID. Read the details, including the updated DNS records.
    return parseDomain(await this.call(path), "");
  }

  /** Asks Resend to check the DNS records again. Resend checks in the background. */
  async verify(id: string): Promise<void> {
    if (!/^[\w-]{1,128}$/.test(id)) throw new ValidationError("Invalid Resend domain");
    await this.call(`/domains/${encodeURIComponent(id)}/verify`, { method: "POST" });
  }

  private call(path: string, init: RequestInit = {}) {
    return requestJson(this.fetcher, baseUrl + path, {
      ...init,
      headers: { authorization: this.authorization, "content-type": "application/json" },
    });
  }
}
