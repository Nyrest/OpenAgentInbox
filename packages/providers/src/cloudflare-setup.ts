import { createHash } from "node:crypto";
import { ValidationError } from "@openagentinbox/shared";
import { normalizedDomain, parseJson, parseObject, ProviderError, readBytes, textField, timeoutMs, vendorUserAgent, type ProviderFetch } from "./common";
import { isSpf, matchesDnsRecord, normalizeDnsHost } from "./dns-records";

const apiOrigin = "https://api.cloudflare.com/client/v4";
const workerCompatibilityDate = "2026-11-30";
const cloudflareSpfInclude = "include:_spf.mx.cloudflare.net";

/** Permission groups the guided setup needs. Keys are documented token-template keys where one exists. */
export const cloudflareSetupPermissions = [
  { id: "workersScripts", templateKey: "workers_scripts", type: "edit" },
  { id: "zone", templateKey: "zone", type: "read" },
  { id: "zoneSettings", templateKey: "zone_settings", type: "edit" },
  { id: "dns", templateKey: "dns", type: "read" },
  { id: "emailSending", templateKey: "email_sending", type: "edit" },
  { id: "emailRoutingRules", templateKey: "email_routing_rule", type: "edit" },
] as const;
export type CloudflarePermissionId = (typeof cloudflareSetupPermissions)[number]["id"];

/** Prefilled Cloudflare "Create API token" page (documented token template URL format). */
export function cloudflareTokenTemplateUrl(name = "OpenAgentInbox Email"): string {
  return tokenTemplate(name, cloudflareSetupPermissions.map(({ templateKey, type }) => ({ key: templateKey, type })));
}

export function cloudflareDnsTokenTemplateUrl() {
  return tokenTemplate("OpenAgentInbox DNS", [{ key: "zone", type: "read" }, { key: "dns", type: "edit" }]);
}

function tokenTemplate(name: string, keys: { key: string; type: string }[]) {
  const url = new URL("https://dash.cloudflare.com/profile/api-tokens");
  url.searchParams.set("permissionGroupKeys", JSON.stringify(keys));
  url.searchParams.set("accountId", "*");
  url.searchParams.set("zoneId", "all");
  url.searchParams.set("name", name);
  return url.href;
}

export type CloudflareZone = { id: string; name: string; accountId: string };

export function matchingCloudflareZone(zones: CloudflareZone[], domain: string, accountId?: string) {
  const target = normalizedDomain(domain);
  return zones.filter((zone) => {
    const name = zone.name.toLowerCase().replace(/\.$/, "");
    return (!accountId || zone.accountId === accountId) && (target === name || target.endsWith(`.${name}`));
  }).sort((a, b) => b.name.length - a.name.length)[0];
}

export type CloudflareDnsEntry = { type: "MX" | "TXT" | "CNAME"; name: string; content: string; priority?: number; ttl?: number };

function hasRoutingSpf(txt: string[]) {
  const spf = txt.filter(isSpf);
  return spf.length === 1 && spf[0]!.trim().replace(/^"|"$/g, "").toLowerCase().split(/\s+/).includes(cloudflareSpfInclude);
}

function routingRecordPresent(required: CloudflareDnsEntry, zoneRecords: CloudflareDnsEntry[]) {
  const rows = zoneRecords.filter(row => row.name === required.name && row.type === required.type);
  // Cloudflare assigns the final MX priorities during provisioning.
  if (required.type === "MX") return rows.some(row => row.priority !== undefined
    && normalizeDnsHost(row.content) === normalizeDnsHost(required.content));
  const txt = rows.map(row => row.content);
  if (isSpf(required.content)) return hasRoutingSpf(txt);
  // Each zone entry is already a separate DNS record, never a split resolver answer.
  return txt.some(value => matchesDnsRecord({ ...required, value: required.content }, { txt: [value] }));
}
export type CloudflareSendingDomain = {
  id: string;
  enabled: boolean;
  dropSuppressedRecipients?: boolean;
  previewEnabled?: boolean;
  returnPathDomain?: string;
  dkimSelector?: string;
  records: CloudflareDnsEntry[];
};
export type CloudflareCatchAll = { enabled: boolean; action: "drop" | "forward" | "worker" | null; targets: string[] };

export type CloudflareInboundPlan = {
  zone: CloudflareZone;
  domain: string;
  missingPermissions: CloudflarePermissionId[];
  routingEnabled: boolean;
  routingDnsReady: boolean;
  supportSubaddress: boolean | null;
  addressRulesUsed: number | null;
  addressRuleEmails: string[];
  /** Records Cloudflare Email Routing needs. Shown so the user knows what changes. */
  requiredRecords: (CloudflareDnsEntry & { confirmed: boolean })[];
  catchAll: CloudflareCatchAll | null;
  routesAddresses: boolean;
  /** The catch-all rule currently sends mail somewhere else. */
  catchAllConflict: boolean;
  dnsConflict: boolean;
};

export class CloudflareApiError extends ProviderError {
  constructor(message: string, readonly status: number, readonly codes: number[]) {
    super(message, status === 429 || status >= 500 ? "temporary" : "permanent", String(status));
    this.name = "CloudflareApiError";
  }

  get isPermissionError() {
    return !this.setupReason && (this.status === 401 || this.status === 403 || this.codes.includes(10000) || this.codes.includes(9109));
  }

  get setupReason() {
    if (this.codes.includes(2008)) return "cloudflareNonCloudflareMx";
    // The published combined zone limit has no documented numeric API error code.
    if (this.status !== 429 && /domains?/i.test(this.message) && /(?:limit|maximum|too many|up to 30|exceed)/i.test(this.message)
      && /(?:\b30\b|zone|subdomains?|domains?[_ .-]limit)/i.test(this.message)) return "cloudflareDomainLimit";
  }
}

function identifier(value: string): string {
  if (!/^[A-Za-z\d_-]{1,64}$/.test(value)) throw new ValidationError("Invalid Cloudflare identifier");
  return value;
}

export function cloudflareWorkerName(connectionId: string): string {
  if (!/[a-z\d]/i.test(connectionId)) throw new ValidationError("Invalid connection identifier");
  // One Worker can receive mail for several domains. Keep the connection tag stable and compact.
  const tag = createHash("sha256").update(connectionId).digest().readUIntBE(0, 6).toString(36);
  return `openagentinbox-receive-email-${tag}`;
}

function routesToWorker(rule: Record<string, unknown>, workerName: string) {
  return Array.isArray(rule.actions) && rule.actions.some((item) => {
    const action = parseObject(item);
    return action.type === "worker" && Array.isArray(action.value) && action.value.includes(workerName);
  });
}

function literalAddresses(rule: Record<string, unknown>): string[] {
  if (!Array.isArray(rule.matchers)) return [];
  return rule.matchers.flatMap((item) => {
    const matcher = parseObject(item);
    return matcher.type === "literal" && matcher.field === "to" && typeof matcher.value === "string" ? [matcher.value.toLowerCase()] : [];
  });
}

// Only remove the exact single-recipient rules emitted by routeAddresses.
function managedLiteral(rule: Record<string, unknown>, worker: string, domain: string) {
  if (!Array.isArray(rule.matchers) || rule.matchers.length !== 1
    || !Array.isArray(rule.actions) || rule.actions.length !== 1) return;
  const [email] = literalAddresses(rule);
  const action = parseObject(rule.actions[0]);
  if (email?.endsWith(`@${domain}`) && rule.name === `OpenAgentInbox ${email}`
    && action.type === "worker" && Array.isArray(action.value) && action.value.length === 1 && action.value[0] === worker) return email;
}

function sendingRecords(list: unknown, domain: string): CloudflareDnsEntry[] {
  if (!Array.isArray(list)) throw new ProviderError("Cloudflare returned an invalid sending DNS record list", "temporary");
  return list.map((item) => {
    const record = parseObject(item);
    const { type } = record;
    if (type !== "MX" && type !== "TXT" && type !== "CNAME") throw new ProviderError("Cloudflare returned an unsupported sending DNS record", "temporary");
    const host = textField(record.name)?.toLowerCase().replace(/\.$/, "");
    const content = textField(record.content);
    if (!host || !content) throw new ProviderError("Cloudflare returned an invalid sending DNS record", "temporary");
    return {
      type, content,
      name: host === "@" ? domain : host === domain || host.endsWith(`.${domain}`) ? host : `${host}.${domain}`,
      ...(typeof record.ttl === "number" ? { ttl: record.ttl } : {}),
      ...(typeof record.priority === "number" ? { priority: record.priority } : {}),
    };
  });
}

export const cloudflareRuleLimit = 200;

function domainRules(rules: Record<string, unknown>[], domain: string) {
  const matches = rules.map(literalAddresses).map((emails) => emails.filter((email) => email.endsWith(`@${domain}`)))
    .filter((emails) => emails.length > 0);
  return { addressRulesUsed: matches.length, addressRuleEmails: matches.flat() };
}

export function requiredRuleCount(usage: { addressRulesUsed: number | null; addressRuleEmails: string[] }, emails: string[]) {
  const existing = new Set(usage.addressRuleEmails);
  return (usage.addressRulesUsed ?? 0) + emails.filter((email) => !existing.has(email.toLowerCase())).length;
}

export const cloudflareChecks = {
  token: null, zones: "zone", dns: "dns", zoneSettings: "zoneSettings",
  routingRules: "emailRoutingRules", workers: "workersScripts", sending: "emailSending",
} as const satisfies Record<string, CloudflarePermissionId | null>;
type CheckKey = keyof typeof cloudflareChecks;
type CheckState = "pass" | "missing" | "unavailable" | "skipped";
export type CloudflareTokenResult = {
  status: "ready" | "incomplete" | "invalid";
  accountId?: string;
  checks: Array<{ key: CheckKey; state: CheckState }>;
};

export class CloudflareSetupClient {
  private readonly token: string;

  constructor(token: string, private readonly fetcher: ProviderFetch = fetch) {
    const trimmed = token.trim();
    if (!/^[\x21-\x7e]{20,512}$/.test(trimmed)) throw new ValidationError("This doesn't look like a Cloudflare API token");
    this.token = trimmed;
  }

  async checkToken(accountId?: string, domain?: string, roles = { receive: true, send: true }): Promise<CloudflareTokenResult> {
    const checks: CloudflareTokenResult["checks"] = [];
    const probe = async <T>(key: CheckKey, run?: () => Promise<T>) => {
      if (!run) {
        checks.push({ key, state: "skipped" });
        return;
      }
      try {
        const value = await run();
        checks.push({ key, state: value ? "pass" : "missing" });
        return value;
      } catch (error) {
        if (!(error instanceof CloudflareApiError) || error.status >= 500 || error.status === 429) throw error;
        if (key === "sending" && error.status === 403 && error.codes.includes(10105)) {
          checks.push({ key, state: "unavailable" });
        } else if ([401, 403].includes(error.status) || error.codes.some(code => [10000, 9109, 10102].includes(code))) {
          checks.push({ key, state: "missing" });
        } else throw error;
      }
    };
    const active = await probe("token", async () => {
      const response = await this.call("/user/tokens/verify").catch(error => {
        if (accountId && error instanceof CloudflareApiError && error.status < 500 && error.codes.includes(10103)) {
          return this.call(`/accounts/${identifier(accountId)}/tokens/verify`);
        }
        throw error;
      });
      return parseObject(response.result).status === "active";
    });
    const zone = await probe("zones", active && roles.receive ? async () => {
      const zones = await this.listZones();
      return domain ? matchingCloudflareZone(zones, domain, accountId) : zones.find(z => !accountId || z.accountId === accountId);
    } : undefined);
    const z = zone && `/zones/${identifier(zone.id)}`;
    accountId ??= zone?.accountId;
    const a = active && accountId && `/accounts/${identifier(accountId)}`;
    await probe("dns", z ? () => this.call(z + "/dns_records?per_page=1") : undefined);
    await probe("zoneSettings", z ? () => this.call(z + "/email/routing") : undefined);
    await probe("routingRules", z ? () => this.call(z + "/email/routing/rules/catch_all") : undefined);
    await probe("workers", a && roles.receive ? () => this.call(a + "/workers/scripts") : undefined);
    await probe("sending", a && roles.send ? () => this.call(a + "/email/sending/limits") : undefined);
    const ready = checks.every(({ key, state }) =>
      state === "pass" || (key === "sending" ? !roles.send : key !== "token" && !roles.receive));
    const status = !active ? "invalid" : ready ? "ready" : "incomplete";
    return { status, accountId, checks };
  }

  /** Returns the active zones this token can see, with the account that owns each zone. */
  async listZones(): Promise<CloudflareZone[]> {
    const zones: CloudflareZone[] = [];
    const perPage = 50;
    for (let page = 1; ; page++) {
      const payload = await this.call(`/zones?status=active&per_page=${perPage}&page=${page}`);
      const list = Array.isArray(payload.result) ? payload.result : [];
      for (const item of list) {
        const zone = parseObject(item);
        const account = zone.account ? parseObject(zone.account) : {};
        const id = textField(zone.id);
        const name = textField(zone.name);
        const accountId = textField(account.id);
        if (zone.status === "active" && id && name && accountId) zones.push({ id, name: name.toLowerCase().replace(/\.$/, ""), accountId });
      }
      const info = payload.result_info ? parseObject(payload.result_info) : {};
      if (!list.length || (typeof info.total_pages === "number" ? page >= info.total_pages : list.length < perPage)) break;
    }
    return zones.sort((a, b) => a.name.localeCompare(b.name));
  }

  async listAccounts(): Promise<{ id: string; name: string }[]> {
    const accounts: { id: string; name: string }[] = [];
    const perPage = 50;
    for (let page = 1; ; page++) {
      const payload = await this.call(`/accounts?per_page=${perPage}&page=${page}`);
      if (!Array.isArray(payload.result)) throw new ProviderError("Cloudflare returned an invalid account list", "temporary");
      for (const entry of payload.result) {
        const account = parseObject(entry);
        const id = textField(account.id);
        const name = textField(account.name);
        if (id && name) accounts.push({ id, name });
      }
      const info = payload.result_info ? parseObject(payload.result_info) : {};
      if (!payload.result.length || (typeof info.total_pages === "number" ? page >= info.total_pages : payload.result.length < perPage)) return accounts;
    }
  }

  async recipientMode(accountId: string) {
    const response = await this.call(`/accounts/${identifier(accountId)}/email/sending/limits`);
    const mode = parseObject(response.result ?? {}).recipient_mode;
    return mode === "verified_only" || mode === "arbitrary" ? mode : undefined;
  }

  async sendingDomain(zoneId: string, name: string): Promise<CloudflareSendingDomain | null> {
    const domain = normalizedDomain(name);
    const path = `/zones/${identifier(zoneId)}/email/sending/subdomains`;
    const list = await this.call(path);
    if (!Array.isArray(list.result)) throw new ProviderError("Cloudflare returned an invalid sending domain list", "temporary");
    const match = list.result.map(parseObject).find((item) => textField(item.name)?.toLowerCase() === domain);
    if (!match) return null;
    const id = textField(match.tag);
    if (!id) throw new ProviderError("Cloudflare returned a sending domain without an ID", "temporary");
    return {
      id, enabled: match.enabled === true, records: await this.sendingDns(zoneId, id, domain),
      ...(typeof match.drop_suppressed_recipients === "boolean" ? { dropSuppressedRecipients: match.drop_suppressed_recipients } : {}),
      ...(typeof match.preview_enabled === "boolean" ? { previewEnabled: match.preview_enabled } : {}),
      ...(match.return_path_domain ? { returnPathDomain: textField(match.return_path_domain) } : {}),
      ...(match.dkim_selector ? { dkimSelector: textField(match.dkim_selector) } : {}),
    };
  }

  async previewSending(zoneId: string, name: string) {
    const domain = normalizedDomain(name);
    const response = await this.call(`/zones/${identifier(zoneId)}/email/sending/subdomains/preview`, {
      method: "POST", body: JSON.stringify({ name: domain }),
    });
    const result = parseObject(response.result);
    const errors = Array.isArray(result.errors) ? result.errors.map((item) => {
      const code = item && typeof item === "object" ? textField(item.code) : undefined;
      return code && /^[a-z0-9_.-]{1,80}$/i.test(code) ? code : "unknown";
    }) : result.errors == null ? [] : ["unknown"];
    return { records: sendingRecords(result.records ?? [], domain), errors };
  }

  private async sendingDns(zoneId: string, tag: string, name: string) {
    const dns = await this.call(`/zones/${identifier(zoneId)}/email/sending/subdomains/${identifier(tag)}/dns`);
    return sendingRecords(dns.result, normalizedDomain(name));
  }

  async onboardSending(zoneId: string, name: string) {
    const path = `/zones/${identifier(zoneId)}/email/sending/subdomains`;
    const response = await this.call(path, {
      method: "POST", body: JSON.stringify({ name: normalizedDomain(name) }),
    });
    const created = parseObject(response.result);
    const tag = textField(created.tag);
    if (!tag) throw new ProviderError("Cloudflare returned a sending domain without an ID", "temporary");
    // Creation has already changed DNS. Keep the readback even if the independent settings update fails.
    const [dns, suppression] = await Promise.allSettled([
      this.sendingDns(zoneId, tag, name),
      created.drop_suppressed_recipients === true ? undefined : this.enableDropSuppressed(zoneId, tag),
    ]);
    return {
      records: dns.status === "fulfilled" ? dns.value : [],
      needsReview: dns.status === "rejected" || suppression.status === "rejected",
    };
  }

  async enableDropSuppressed(zoneId: string, tag: string) {
    await this.call(`/zones/${identifier(zoneId)}/email/sending/subdomains/${identifier(tag)}`, {
      method: "PATCH", body: JSON.stringify({ drop_suppressed_recipients: true }),
    });
  }

  async enableSubaddressing(zoneId: string) {
    await this.call(`/zones/${identifier(zoneId)}/email/routing`, {
      method: "PATCH", body: JSON.stringify({ support_subaddress: true }),
    });
  }

  async requiredRoutingRecords(zone: CloudflareZone, domain: string): Promise<CloudflareDnsEntry[]> {
    if (!matchingCloudflareZone([zone], domain)) throw new ValidationError("Domain is outside the Cloudflare zone");
    // GET returns zone-relative requirements. Its deprecated subdomain query has no stable response schema.
    const required = await this.call(`/zones/${identifier(zone.id)}/email/routing/dns`);
    if (!Array.isArray(required.result)) throw new ProviderError("Cloudflare returned an invalid routing DNS record list", "temporary");
    return required.result.flatMap((item) => {
      const record = parseObject(item);
      const type = textField(record.type);
      const content = textField(record.content);
      if (!content || (type !== "MX" && type !== "TXT")) return [];
      const owner = textField(record.name)?.toLowerCase().replace(/\.$/, "");
      const prefix = !owner || owner === "@" || owner === zone.name ? ""
        : owner.endsWith(`.${zone.name}`) ? owner.slice(0, -zone.name.length - 1) : owner;
      return [{ type, content, name: prefix ? `${prefix}.${domain}` : domain,
        priority: typeof record.priority === "number" ? record.priority : undefined }];
    });
  }

  async plan(zone: CloudflareZone, workerName?: string, options?: { sending?: boolean; domain?: string }): Promise<CloudflareInboundPlan> {
    identifier(zone.id);
    identifier(zone.accountId);
    const domain = normalizedDomain(options?.domain ?? zone.name);
    const apex = domain === zone.name;
    const missing = new Set<CloudflarePermissionId>();
    const probe = async <T>(permission: CloudflarePermissionId, run: () => Promise<T>): Promise<T | null> => {
      try {
        return await run();
      } catch (error) {
        if (error instanceof CloudflareApiError && error.isPermissionError) {
          missing.add(permission);
          return null;
        }
        throw error;
      }
    };

    const settings = await probe("zoneSettings", () => this.call(`/zones/${zone.id}/email/routing`));
    const settingsResult = settings?.result ? parseObject(settings.result) : null;
    const requiredRecords = await probe("zoneSettings", () => this.requiredRoutingRecords(zone, domain)) ?? [];
    const existing = await probe("dns", () => this.listRecords(zone.id, domain));
    const catchAll = apex ? await probe("emailRoutingRules", () => this.getCatchAll(zone.id)) : null;
    const rules = workerName ? await probe("emailRoutingRules", () => this.addressRules(zone.id)) : [];
    if (options?.sending) await probe("emailSending", () => this.sendingDomain(zone.id, domain));
    const routesAddresses = Boolean(workerName && rules?.some((rule) => rule.enabled === true
      && routesToWorker(rule, workerName) && literalAddresses(rule).some((email) => email.endsWith(`@${domain}`))));

    // Email Routing can assign different priorities when it provisions the same MX hosts.
    const mxSet = (records: CloudflareDnsEntry[]) => records.filter((r) => r.type === "MX")
      .map((r) => normalizeDnsHost(r.content)).sort();
    const wantedMx = mxSet(requiredRecords);
    const currentMx = mxSet(existing ?? []);
    const txt = (existing ?? []).filter(r => r.type === "TXT").map(r => r.content);
    const changesMx = currentMx.length > 0 && JSON.stringify(currentMx) !== JSON.stringify(wantedMx);
    const routingEnabled = settingsResult?.enabled === true
      && (apex || (currentMx.length > 0 && !changesMx && hasRoutingSpf(txt)));
    // /routing/dns lists requirements. The zone's configuration status is on /routing.
    const zoneReady = routingEnabled && wantedMx.length > 0
      && (settingsResult?.status === undefined || settingsResult.status === "ready");
    // Enabling Email Routing creates a complete set. Never ask it to modify a partial set.
    let dnsConflict = !routingEnabled && (!wantedMx.length || !requiredRecords.some((r) => r.type === "TXT" && isSpf(r.content))
      || currentMx.length > 0 || txt.some(isSpf) || !!existing?.some((row) => row.type === "CNAME"));
    const zoneRecords = [...(existing ?? [])];
    // Zone status describes the apex only. Read all required subdomain owners, including
    // selectors, even if MX or SPF already conflict. Each missing row must stay visible.
    if (!apex || (!routingEnabled && !dnsConflict)) {
      for (const host of new Set(requiredRecords.map((record) => record.name))) {
        if (host === domain) continue;
        const records = await probe("dns", () => this.listRecords(zone.id, host));
        zoneRecords.push(...(records ?? []));
        if (!routingEnabled && records?.some((record) => record.type === "CNAME" || record.type === "TXT")) dnsConflict = true;
      }
    }
    const checkedRecords = requiredRecords.map(record => ({
      ...record, confirmed: apex ? zoneReady : routingRecordPresent(record, zoneRecords),
    }));
    const catchAllConflict = Boolean(catchAll?.enabled && catchAll.action !== "drop"
      && !(catchAll.action === "worker" && workerName && catchAll.targets.length === 1 && catchAll.targets[0] === workerName));
    return {
      zone, domain,
      missingPermissions: cloudflareSetupPermissions.map(({ id }) => id).filter((id) => missing.has(id)),
      routingEnabled,
      routingDnsReady: zoneReady && checkedRecords.every(record => record.confirmed),
      supportSubaddress: typeof settingsResult?.support_subaddress === "boolean" ? settingsResult.support_subaddress : null,
      ...(rules && workerName ? domainRules(rules, domain) : { addressRulesUsed: null, addressRuleEmails: [] }),
      requiredRecords: checkedRecords,
      routesAddresses,
      catchAll,
      catchAllConflict,
      dnsConflict,
    };
  }

  // https://developers.cloudflare.com/api/workers/legacy/scripts/content/methods/get/
  async workerSource(accountId: string, name: string): Promise<string> {
    if (!/^[a-z\d][a-z\d-]{0,62}$/.test(name)) throw new ValidationError("Invalid Worker name");
    const response = await this.fetcher(`${apiOrigin}/accounts/${identifier(accountId)}/workers/scripts/${name}/content/v2`, {
      headers: { authorization: `Bearer ${this.token}`, "user-agent": vendorUserAgent },
      redirect: "error", signal: AbortSignal.timeout(timeoutMs),
    });
    const type = response.headers.get("content-type") ?? "";
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new ProviderError("Cloudflare Worker download failed", "temporary", String(response.status));
    }
    const source = await readBytes(response.body, 4 * 1024 * 1024);
    if (!/^multipart\//i.test(type)) return source.toString("utf8");
    const form = await new Response(new Uint8Array(source), { headers: {
      "content-type": type.replace(/^multipart\/mixed/i, "multipart/form-data"),
    } }).formData();
    // Additional modules imply customization. Never replace a multi-file project.
    const main = form.get("worker.js");
    if (!main || Array.from(form.keys()).length !== 1) return "";
    return typeof main === "string" ? main : main.text();
  }

  async uploadWorker(accountId: string, name: string, source: string, secret: string): Promise<void> {
    if (!/^[a-z\d][a-z\d-]{0,62}$/.test(name)) throw new ValidationError("Invalid Worker name");
    const form = new FormData();
    form.set("metadata", new Blob([JSON.stringify({
      main_module: "worker.js",
      compatibility_date: workerCompatibilityDate,
      observability: { enabled: true, head_sampling_rate: 1 },
      bindings: [{ type: "secret_text", name: "OAI_WEBHOOK_SECRET", text: secret }],
    })], { type: "application/json" }), "metadata.json");
    form.set("worker.js", new Blob([source], { type: "application/javascript+module" }), "worker.js");
    await this.call(`/accounts/${identifier(accountId)}/workers/scripts/${name}`, { method: "PUT", body: form });
  }

  /** Conflicting DNS records must first be reviewed and applied via the domain DNS preview. */
  async enableRouting(plan: CloudflareInboundPlan): Promise<void> {
    if (plan.dnsConflict || plan.missingPermissions.length) throw new ValidationError("Review the Cloudflare DNS configuration before enabling Email Routing");
    await this.call(`/zones/${identifier(plan.zone.id)}/email/routing/dns`, { method: "POST", body: JSON.stringify({ name: plan.domain }) });
  }

  /** Read the published zone entries. The routing DNS endpoint only describes requirements. */
  async routingDns(zoneId: string, domain: string, required: CloudflareDnsEntry[]) {
    const selectors = [...new Set(required.filter((row) => row.name.endsWith(`._domainkey.${domain}`)).map((row) => row.name))];
    const results = await Promise.allSettled([domain, ...selectors].map((name) => this.listRecords(zoneId, name)));
    const rows = results.flatMap((result) => result.status === "fulfilled" ? result.value : []);
    const mx = rows.filter((row) => row.name === domain && row.type === "MX");
    const spf = rows.filter((row) => row.name === domain && row.type === "TXT" && isSpf(row.content));
    const dkim = rows.filter((row) => selectors.includes(row.name) && row.type === "TXT");
    const needsReview = results.some((result) => result.status === "rejected") || !mx.length
      || mx.some((row) => !/^route[0-9]+\.mx\.cloudflare\.net$/.test(normalizeDnsHost(row.content)))
      || required.some(record => !routingRecordPresent(record, rows));
    return { records: [...mx, ...spf, ...dkim], needsReview };
  }

  async routeCatchAll(zoneId: string, workerName: string): Promise<boolean> {
    const current = await this.getCatchAll(identifier(zoneId));
    if (current.enabled && current.action !== "drop") {
      return current.action === "worker" && current.targets.length === 1 && current.targets[0] === workerName;
    }
    await this.call(`/zones/${identifier(zoneId)}/email/routing/rules/catch_all`, {
      method: "PUT",
      body: JSON.stringify({
        name: "OpenAgentInbox catch-all", enabled: true,
        matchers: [{ type: "all" }],
        actions: [{ type: "worker", value: [workerName] }],
      }),
    });
    return true;
  }

  async routeAddresses(zoneId: string, workerName: string, addresses: string[], reconcileDomain?: string) {
    const zone = identifier(zoneId);
    const rules = await this.addressRules(zone);
    const domain = reconcileDomain ?? addresses[0]?.split("@").at(-1)?.toLowerCase();
    if (!domain || addresses.some((email) => !email.toLowerCase().endsWith(`@${domain}`))) {
      throw new ValidationError("Expected addresses for one domain");
    }
    const wanted = new Set(addresses.map(email => email.toLowerCase()));
    const stale = reconcileDomain ? rules.filter(rule => {
      const email = managedLiteral(rule, workerName, domain);
      return email && !wanted.has(email) && rule.id && rule.id !== "catch_all";
    }) : [];
    // A replacement needs a free slot while the old rule still delivers mail.
    const needed = requiredRuleCount(domainRules(rules, domain), addresses);
    if (needed > cloudflareRuleLimit) throw new ProviderError("Cloudflare routing rule limit exceeded", "permanent", "cloudflareRuleLimit");
    const path = `/zones/${zone}/email/routing/rules`;
    for (const address of addresses) {
      const matches = rules.filter(rule => literalAddresses(rule).includes(address.toLowerCase()));
      if (matches.some(rule => rule.enabled === true && routesToWorker(rule, workerName))) continue;
      const existing = matches[0];
      const id = existing && textField(existing.id);
      if (existing && (!id || id === "catch_all" || matches.length !== 1 || !managedLiteral(existing, workerName, domain))) {
        throw new ValidationError(`A Cloudflare rule already handles ${address}`);
      }
      await this.call(id ? `${path}/${identifier(id)}` : path, {
        method: id ? "PUT" : "POST",
        body: JSON.stringify({
          name: `OpenAgentInbox ${address}`, enabled: true, matchers: [{ type: "literal", field: "to", value: address }],
          actions: [{ type: "worker", value: [workerName] }],
        }),
      });
    }
    for (const rule of stale) {
      await this.call(`${path}/${identifier(textField(rule.id) ?? "")}`, { method: "DELETE" });
    }
    return needed - stale.length;
  }

  private async addressRules(zoneId: string): Promise<Record<string, unknown>[]> {
    const rules: Record<string, unknown>[] = [];
    for (let page = 1; ; page++) {
      const payload = await this.call(`/zones/${identifier(zoneId)}/email/routing/rules?per_page=50&page=${page}`);
      if (!Array.isArray(payload.result)) throw new ProviderError("Cloudflare returned an invalid routing rule list", "temporary");
      rules.push(...payload.result.map(parseObject));
      const info = payload.result_info ? parseObject(payload.result_info) : {};
      if (!payload.result.length || (typeof info.total_pages === "number" ? page >= info.total_pages : payload.result.length < 50)) return rules;
    }
  }

  private async getCatchAll(zoneId: string): Promise<CloudflareCatchAll> {
    const rule = parseObject((await this.call(`/zones/${zoneId}/email/routing/rules/catch_all`)).result ?? {});
    const action = Array.isArray(rule.actions) && rule.actions.length === 1 && rule.actions[0] ? parseObject(rule.actions[0]) : {};
    const type = action.type === "drop" || action.type === "forward" || action.type === "worker" ? action.type : null;
    const targets = Array.isArray(action.value) ? action.value.filter((value): value is string => typeof value === "string") : [];
    return { enabled: rule.enabled === true, action: type, targets };
  }

  async listRecords(zoneId: string, name: string): Promise<CloudflareDnsEntry[]> {
    const zone = identifier(zoneId);
    const records: CloudflareDnsEntry[] = [];
    for (let page = 1; ; page++) {
      const payload = await this.call(`/zones/${zone}/dns_records?name.exact=${encodeURIComponent(name)}&per_page=100&page=${page}`);
      if (!Array.isArray(payload.result)) throw new ProviderError("Cloudflare returned an invalid DNS record list", "temporary");
      for (const item of payload.result) {
        const { type, content, priority, ttl } = parseObject(item);
        if (type !== "MX" && type !== "TXT" && type !== "CNAME") continue;
        if (typeof content !== "string") throw new ProviderError("Cloudflare returned an invalid DNS record", "temporary");
        records.push({ type, content, name, priority: typeof priority === "number" ? priority : undefined,
          ...(typeof ttl === "number" ? { ttl } : {}) });
      }
      const info = payload.result_info ? parseObject(payload.result_info) : {};
      if (!payload.result.length || (typeof info.total_pages === "number" ? page >= info.total_pages : payload.result.length < 100)) return records;
    }
  }

  private async call(path: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}`, "user-agent": vendorUserAgent };
    if (typeof init.body === "string") headers["content-type"] = "application/json";
    let response: Response;
    try {
      response = await this.fetcher(apiOrigin + path, { ...init, headers, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw new ProviderError("Cloudflare did not respond", "temporary");
    }
    let payload: Record<string, unknown> = {};
    try {
      if (response.body) payload = parseJson((await readBytes(response.body, 4 * 1024 * 1024)).toString("utf8"));
    } catch {
      payload = {};
    }
    if (!response.ok || payload.success !== true) {
      const errors = Array.isArray(payload.errors) ? payload.errors.map((item) => parseObject(item)) : [];
      const codes = errors.flatMap((error) => typeof error.code === "number" ? [error.code] : []);
      const message = errors.map((error) => textField(error.message)).filter(Boolean).join("; ").replaceAll(this.token, "[redacted]") || "Cloudflare rejected the request";
      throw new CloudflareApiError(message, response.ok ? 400 : response.status, codes);
    }
    return payload;
  }
}
