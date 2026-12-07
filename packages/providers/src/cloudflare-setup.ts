import { ValidationError } from "@openagentinbox/shared";
import { parseJson, parseObject, ProviderError, readBytes, textField, timeoutMs, type ProviderFetch } from "./common";

const apiOrigin = "https://api.cloudflare.com/client/v4";
const workerCompatibilityDate = "2026-11-30";
const cloudflareSpfInclude = "include:_spf.mx.cloudflare.net";

/** Permission groups the guided setup needs. Keys are documented token-template keys where one exists. */
export const cloudflareSetupPermissions = [
  { id: "workersScripts", templateKey: "workers_scripts", type: "edit", label: "Account · Workers Scripts · Edit" },
  { id: "zone", templateKey: "zone", type: "read", label: "Zone · Zone · Read" },
  { id: "zoneSettings", templateKey: "zone_settings", type: "edit", label: "Zone · Zone Settings · Edit" },
  { id: "dns", templateKey: "dns", type: "edit", label: "Zone · DNS · Edit" },
  // No documented template key exists for Email Routing Rules, so it must be added on the token form.
  { id: "emailRoutingRules", templateKey: null, type: "edit", label: "Zone · Email Routing Rules · Edit" },
] as const;
export type CloudflarePermissionId = (typeof cloudflareSetupPermissions)[number]["id"];

/** Prefilled Cloudflare "Create API token" page (documented token template URL format). */
export function cloudflareTokenTemplateUrl(name = "OpenAgentInbox"): string {
  const keys = cloudflareSetupPermissions.flatMap(({ templateKey, type }) => templateKey ? [{ key: templateKey, type }] : []);
  const url = new URL("https://dash.cloudflare.com/profile/api-tokens");
  url.searchParams.set("permissionGroupKeys", JSON.stringify(keys));
  url.searchParams.set("accountId", "*");
  url.searchParams.set("zoneId", "all");
  url.searchParams.set("name", name);
  return url.href;
}

export type CloudflareZone = { id: string; name: string; accountId: string; accountName: string };
export type CloudflareDnsEntry = { id?: string; type: string; name: string; content: string; priority?: number };
export type CloudflareCatchAll = { enabled: boolean; action: "drop" | "forward" | "worker" | null; targets: string[] };

export type CloudflareInboundPlan = {
  zone: CloudflareZone;
  missingPermissions: CloudflarePermissionId[];
  routingEnabled: boolean;
  routingStatus: string | null;
  /** Records Cloudflare Email Routing needs. Shown so the user knows what changes. */
  requiredRecords: CloudflareDnsEntry[];
  /** Existing MX records that point elsewhere and would stop receiving mail. */
  conflictingMx: CloudflareDnsEntry[];
  /** Existing SPF record that will be extended with Cloudflare's include. */
  spfUpdate: { before: CloudflareDnsEntry; after: string } | null;
  catchAll: CloudflareCatchAll | null;
  /** The catch-all rule currently sends mail somewhere else. */
  catchAllConflict: boolean;
  requiresDnsConfirmation: boolean;
};

export class CloudflareApiError extends ProviderError {
  constructor(message: string, readonly status: number, readonly codes: number[]) {
    super(message, status === 429 || status >= 500 ? "temporary" : "permanent", String(status));
    this.name = "CloudflareApiError";
  }

  get isPermissionError() {
    return this.status === 401 || this.status === 403 || this.codes.includes(10000) || this.codes.includes(9109);
  }
}

function identifier(value: string): string {
  if (!/^[A-Za-z\d_-]{1,64}$/.test(value)) throw new ValidationError("Invalid Cloudflare identifier");
  return value;
}

export function cloudflareWorkerName(connectionId: string): string {
  const suffix = connectionId.toLowerCase().replace(/[^a-z\d]/g, "").slice(0, 12);
  if (!suffix) throw new ValidationError("Invalid connection identifier");
  return `openagentinbox-inbound-${suffix}`;
}

function spfAll(content: string) {
  return /^v=spf1(?:\s|$)/i.test(content.replace(/^"|"$/g, ""));
}

/** Insert Cloudflare's include before the final "all" mechanism so existing senders keep working. */
export function mergeSpf(existing: string): string {
  const value = existing.replace(/^"|"$/g, "").trim();
  if (value.split(/\s+/).some((term) => term.toLowerCase() === cloudflareSpfInclude)) return value;
  const terms = value.split(/\s+/);
  const allIndex = terms.findIndex((term) => /^[+\-~?]?all$/i.test(term) || /^redirect=/i.test(term));
  if (allIndex === -1) return [...terms, cloudflareSpfInclude].join(" ");
  terms.splice(allIndex, 0, cloudflareSpfInclude);
  return terms.join(" ");
}

export class CloudflareSetupClient {
  private readonly token: string;

  constructor(token: string, private readonly fetcher: ProviderFetch = fetch) {
    const trimmed = token.trim();
    if (!/^[\x21-\x7e]{20,512}$/.test(trimmed)) throw new ValidationError("This doesn't look like a Cloudflare API token");
    this.token = trimmed;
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
        if (id && name && accountId) zones.push({ id, name, accountId, accountName: textField(account.name) ?? accountId });
      }
      const info = payload.result_info ? parseObject(payload.result_info) : {};
      if (!list.length || (typeof info.total_pages === "number" ? page >= info.total_pages : list.length < perPage)) break;
    }
    return zones.sort((a, b) => a.name.localeCompare(b.name));
  }

  async plan(zone: CloudflareZone, workerName?: string): Promise<CloudflareInboundPlan> {
    identifier(zone.id);
    identifier(zone.accountId);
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
    const routingEnabled = settingsResult?.enabled === true;
    const routingStatus = textField(settingsResult?.status) ?? null;
    const required = await probe("zoneSettings", () => this.call(`/zones/${zone.id}/email/routing/dns`));
    const requiredRecords = (Array.isArray(required?.result) ? required.result : []).flatMap((item) => {
      const record = parseObject(item);
      const type = textField(record.type);
      const content = textField(record.content);
      if (!type || !content || (type !== "MX" && type !== "TXT")) return [];
      const name = textField(record.name);
      return [{
        type, content, name: !name || name === "@" ? zone.name : name,
        priority: typeof record.priority === "number" ? record.priority : undefined,
      }];
    });
    const existing = await probe("dns", () => this.listRecords(zone.id, zone.name));
    const catchAll = await probe("emailRoutingRules", () => this.getCatchAll(zone.id));
    await probe("workersScripts", () => this.call(`/accounts/${zone.accountId}/workers/scripts`));

    const requiredMx = new Set(requiredRecords.filter((r) => r.type === "MX").map((r) => r.content.toLowerCase()));
    const conflictingMx = routingEnabled ? [] : (existing ?? [])
      .filter((record) => record.type === "MX" && !requiredMx.has(record.content.toLowerCase()));
    const currentSpf = (existing ?? []).find((record) => record.type === "TXT" && spfAll(record.content));
    const merged = currentSpf ? mergeSpf(currentSpf.content) : null;
    const spfUpdate = !routingEnabled && currentSpf && merged && merged !== currentSpf.content.replace(/^"|"$/g, "").trim()
      ? { before: currentSpf, after: merged } : null;
    const catchAllConflict = Boolean(catchAll?.enabled && catchAll.action !== "drop"
      && !(catchAll.action === "worker" && workerName && catchAll.targets.includes(workerName)));
    return {
      zone,
      missingPermissions: cloudflareSetupPermissions.map(({ id }) => id).filter((id) => missing.has(id)),
      routingEnabled,
      routingStatus,
      requiredRecords,
      conflictingMx,
      spfUpdate,
      catchAll,
      catchAllConflict,
      requiresDnsConfirmation: conflictingMx.length > 0 || spfUpdate !== null,
    };
  }

  async uploadWorker(accountId: string, name: string, source: string, secret: string): Promise<void> {
    if (!/^[a-z\d][a-z\d-]{0,62}$/.test(name)) throw new ValidationError("Invalid Worker name");
    const form = new FormData();
    form.set("metadata", new Blob([JSON.stringify({
      main_module: "worker.js",
      compatibility_date: workerCompatibilityDate,
      bindings: [{ type: "secret_text", name: "OAI_WEBHOOK_SECRET", text: secret }],
    })], { type: "application/json" }), "metadata.json");
    form.set("worker.js", new Blob([source], { type: "application/javascript+module" }), "worker.js");
    await this.call(`/accounts/${identifier(accountId)}/workers/scripts/${name}`, { method: "PUT", body: form });
  }

  /** Removes the MX records the user agreed to replace, extends SPF, then turns on Email Routing. */
  async enableRouting(plan: CloudflareInboundPlan): Promise<{ status: string | null; enabled: boolean }> {
    const zoneId = identifier(plan.zone.id);
    for (const record of plan.conflictingMx) {
      if (record.id) await this.call(`/zones/${zoneId}/dns_records/${identifier(record.id)}`, { method: "DELETE" });
    }
    if (plan.spfUpdate?.before.id) {
      await this.call(`/zones/${zoneId}/dns_records/${identifier(plan.spfUpdate.before.id)}`, {
        method: "PATCH", body: JSON.stringify({ content: plan.spfUpdate.after }),
      });
    }
    await this.call(`/zones/${zoneId}/email/routing/dns`, { method: "POST", body: JSON.stringify({ name: plan.zone.name }) });
    return this.routingStatus(zoneId);
  }

  async routingStatus(zoneId: string): Promise<{ status: string | null; enabled: boolean }> {
    const settings = parseObject((await this.call(`/zones/${identifier(zoneId)}/email/routing`)).result);
    return { status: textField(settings.status) ?? null, enabled: settings.enabled === true };
  }

  async routeCatchAll(zoneId: string, workerName: string): Promise<void> {
    await this.call(`/zones/${identifier(zoneId)}/email/routing/rules/catch_all`, {
      method: "PUT",
      body: JSON.stringify({
        name: "OpenAgentInbox", enabled: true,
        matchers: [{ type: "all" }],
        actions: [{ type: "worker", value: [workerName] }],
      }),
    });
  }

  async routeAddresses(zoneId: string, workerName: string, addresses: string[]): Promise<void> {
    const zone = identifier(zoneId);
    const payload = await this.call(`/zones/${zone}/email/routing/rules?per_page=50`);
    const rules = (Array.isArray(payload.result) ? payload.result : []).map((item) => parseObject(item));
    for (const address of addresses) {
      const body = JSON.stringify({
        name: `OpenAgentInbox ${address}`, enabled: true,
        matchers: [{ type: "literal", field: "to", value: address }],
        actions: [{ type: "worker", value: [workerName] }],
      });
      const existing = rules.find((rule) => (Array.isArray(rule.matchers) ? rule.matchers : []).some((matcher) => {
        const value = parseObject(matcher);
        return value.type === "literal" && String(value.value).toLowerCase() === address.toLowerCase();
      }));
      const id = existing && textField(existing.id);
      if (id) await this.call(`/zones/${zone}/email/routing/rules/${identifier(id)}`, { method: "PUT", body });
      else await this.call(`/zones/${zone}/email/routing/rules`, { method: "POST", body });
    }
  }

  private async getCatchAll(zoneId: string): Promise<CloudflareCatchAll> {
    const rule = parseObject((await this.call(`/zones/${zoneId}/email/routing/rules/catch_all`)).result ?? {});
    const action = Array.isArray(rule.actions) && rule.actions[0] ? parseObject(rule.actions[0]) : {};
    const type = action.type === "drop" || action.type === "forward" || action.type === "worker" ? action.type : null;
    const targets = Array.isArray(action.value) ? action.value.filter((value): value is string => typeof value === "string") : [];
    return { enabled: rule.enabled === true, action: type, targets };
  }

  private async listRecords(zoneId: string, name: string): Promise<CloudflareDnsEntry[]> {
    const payload = await this.call(`/zones/${zoneId}/dns_records?name.exact=${encodeURIComponent(name)}&per_page=100`);
    return (Array.isArray(payload.result) ? payload.result : []).flatMap((item) => {
      const record = parseObject(item);
      const type = textField(record.type);
      const content = textField(record.content);
      const id = textField(record.id);
      if (!type || !content || !id) return [];
      return [{ id, type, content, name, priority: typeof record.priority === "number" ? record.priority : undefined }];
    });
  }

  private async call(path: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}` };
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
      const message = errors.map((error) => textField(error.message)).filter(Boolean).join("; ") || "Cloudflare rejected the request";
      throw new CloudflareApiError(message.slice(0, 300), response.ok ? 400 : response.status, codes);
    }
    return payload;
  }
}
