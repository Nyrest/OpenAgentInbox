import { ValidationError } from "@openagentinbox/shared";
import { parseObject, ProviderError, requestJson, textField, type ProviderFetch } from "./common";

const baseUrl = "https://api.resend.com";

export type ResendDomainRecord = { type: "MX" | "TXT" | "CNAME"; name: string; value: string; priority?: number; purpose: string };
export type ResendDomain = {
  id: string;
  name: string;
  status: string;
  sending: boolean;
  receiving: boolean;
  records: ResendDomainRecord[];
};

function normalizedDomain(value: string): string {
  const domain = value.trim().toLowerCase().replace(/\.$/, "");
  if (domain.length > 253 || !/^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z]{2,63}$/.test(domain)) {
    throw new ValidationError("Enter a domain like example.com");
  }
  return domain;
}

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
    records.push({ type, name: fullName(name, domain), value: content, priority, purpose: textField(record.record) ?? "" });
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
    const list = await this.call("/domains");
    const entry = (Array.isArray(list.data) ? list.data : []).map((item) => parseObject(item))
      .find((item) => textField(item.name)?.toLowerCase() === domain);
    const id = entry && textField(entry.id);
    if (!id) return null;
    return parseDomain(await this.call(`/domains/${encodeURIComponent(id)}`), domain);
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
