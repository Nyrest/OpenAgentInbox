import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { composeMimeBytes } from "@openagentinbox/mail-engine";
import { MemoryStreamingStorage } from "@openagentinbox/storage";
import { MessageService } from "../src/message-service";
import { MailDeliveryTest } from "../src/delivery-test";
import { PGlite } from "@electric-sql/pglite";
import { createDbClient, domains, inboxes as inboxRows, member, notifications, organization, providerConnections, runMigrations, user, type DbClient } from "@openagentinbox/db";
import { AwsSetupClient, type LiveDnsResolver } from "@openagentinbox/providers";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError, type ActorContext } from "@openagentinbox/shared";
import { eq } from "drizzle-orm";
import { AuthzService } from "../src/authz";
import { DomainService } from "../src/domain-service";
import { DomainSetupService, mergeSpfMechanisms, toBindZoneFile, type SetupRecord } from "../src/domain-setup";
import { InboxService } from "../src/inbox-service";
import { NotificationService } from "../src/notification-service";
import { ProviderSetupService } from "../src/provider-setup";
import { ProviderService } from "../src/provider-service";

const owner: ActorContext = { credential: "session", userId: "d-owner", scopes: [] };
const otherOwner: ActorContext = { credential: "session", userId: "d-other", scopes: [] };
const viewer: ActorContext = { credential: "session", userId: "d-viewer", scopes: [] };
const encryptionKey = "cd".repeat(32);
const resendKey = "re_secret_resend_key_123";
const cloudflareToken = "cf-domain-token-abcdefghijklmnop";

// ---- fake DNS -------------------------------------------------------------
const ns = new Map<string, string[]>();
const txt = new Map<string, string[][]>();
const mx = new Map<string, { exchange: string; priority: number }[]>();
const cname = new Map<string, string[]>();
const notFound = () => Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
const dns: LiveDnsResolver = {
  async resolveNs(name) { const found = ns.get(name); if (!found) throw notFound(); return found; },
  async resolveTxt(name) { return txt.get(name) ?? []; },
  async resolveMx(name) { return mx.get(name) ?? []; },
  async resolveCname(name) { return cname.get(name) ?? []; },
};

// ---- fake Resend and Cloudflare APIs ---------------------------------------
const resendDomains = new Map<string, Record<string, unknown>>();
const resendCreates: unknown[] = [];
const resendPatches: unknown[] = [];
const routing = { enabled: false, worker: "", ruleWrites: 0, enableWrites: 0 };
const cfSending = { name: "", enabled: false, forbidden: false, writes: 0, drop: false, recipientMode: "verified_only",
  previewErrors: [] as { code: string }[], key: "livePreviewKey" };
let plusEnabled = false;
let plusWrites = 0;
let routingError: { code: number; message: string } | undefined;
const cloudflareWrites: string[] = [];
const routeZone = { id: "zone-mail", name: "example.com", status: "active", account: { id: "acct-1", name: "Acme" } };
const enabledRoutingNames: string[] = [];
const addressRules: { id: string; enabled: boolean; matchers: { type: string; field: string; value: string }[]; actions: unknown[] }[] = [];
let failingAddress: string | undefined;
const cloudflareRecords: { id: string; type: string; name: string; content: string; priority?: number; ttl: number }[] = [];
const cloudflareBatches: { deletes: { id: string }[]; patches: unknown[]; posts: { type: string; name: string; content: string }[] }[] = [];
let nextRecord = 1;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

async function fakeFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  const method = init?.method ?? "GET";
  const auth = new Headers(init?.headers).get("authorization");
  if (url.hostname === "api.resend.com") {
    if (auth !== `Bearer ${resendKey}`) return json({ message: "Invalid API key" }, 401);
    if (url.pathname === "/domains" && method === "GET") {
      return json({ data: [...resendDomains.values()].map(({ id, name }) => ({ id, name })) });
    }
    if (url.pathname === "/domains" && method === "POST") {
      const body = JSON.parse(String(init?.body));
      resendCreates.push(body);
      const created = {
        id: "rd-1", name: body.name, status: "not_started", capabilities: body.capabilities,
        records: [
          { record: "SPF", name: "send", type: "MX", value: "feedback-smtp.us-east-1.amazonses.com", priority: 10, status: "not_started" },
          { record: "SPF", name: "send", type: "TXT", value: "\"v=spf1 include:amazonses.com ~all\"", status: "not_started" },
          { record: "DKIM", name: "resend._domainkey", type: "TXT", value: "p=MIGfMA0GCSqGSIb3DQEB", status: "not_started" },
        ],
      };
      resendDomains.set(created.id, created);
      return json(created);
    }
    const match = /^\/domains\/([\w-]+)(\/verify)?$/.exec(url.pathname);
    if (match && method === "PATCH") {
      if (match[1] === "rd-no-send") return json({ message: "Forbidden" }, 403);
      const domain = resendDomains.get(match[1]!);
      if (!domain) return json({ message: "Not found" }, 404);
      const patch = JSON.parse(String(init?.body));
      resendPatches.push(patch);
      domain.capabilities = { ...domain.capabilities as object, ...patch.capabilities };
      return json({ object: "domain", id: domain.id });
    }
    if (match && resendDomains.has(match[1]!)) return json(match[2] ? { object: "domain", id: match[1] } : resendDomains.get(match[1]!));
    return json({ message: "Not found" }, 404);
  }
  if (url.hostname === "api.cloudflare.com") {
    if (auth !== `Bearer ${cloudflareToken}`) return json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, 403);
    const path = url.pathname.replace(/^\/client\/v4/, "");
    if (method !== "GET" && !path.endsWith("/preview")) cloudflareWrites.push(method + " " + path);
    if (path === "/zones") {
      const name = url.searchParams.get("name");
      const zones = [routeZone, { id: "zone-acme", name: "acme.com", status: "active", account: { id: "acct-1", name: "Acme" } }];
      return json({ success: true, result: name ? zones.filter((zone) => zone.name === name) : zones, result_info: { total_pages: 1 } });
    }
    if (path === "/accounts/acct-1/email/sending/limits") {
      if (cfSending.recipientMode === "forbidden") return json({ success: false, errors: [{ code: 10000 }] }, 403);
      return json({ success: true, result: { recipient_mode: cfSending.recipientMode || undefined } });
    }
    if (path.startsWith("/zones/zone-acme/email/sending/subdomains")) {
      if (cfSending.forbidden) return json({ success: false, errors: [{ code: 10000, message: "Forbidden" }] }, 403);
      const tag = "test-sending-id";
      if (path.endsWith("/preview") && method === "POST") {
        const { name } = JSON.parse(String(init?.body));
        return json({ success: true, result: { records: [
          { type: "MX", name: `cf-bounce.${name}`, content: "route2.mx.cloudflare.net", priority: 37 },
          { type: "TXT", name: `cf-bounce.${name}`, content: "v=spf1 include:_spf.mx.cloudflare.net ~all" },
          { type: "TXT", name: `custom._domainkey.${name}`, content: `v=DKIM1; p=${cfSending.key}` },
          { type: "TXT", name: `_dmarc.${name}`, content: "v=DMARC1; p=reject;" },
        ], errors: cfSending.previewErrors } });
      }
      if (path.endsWith("/dns")) return json({ success: true, result: [
        { type: "MX", name: `cf-bounce.${cfSending.name}`, content: "route1.mx.cloudflare.net", priority: 30 },
        { type: "MX", name: `cf-bounce.${cfSending.name}`, content: "route2.mx.cloudflare.net", priority: 31, ttl: 300 },
        { type: "TXT", name: `cf-bounce.${cfSending.name}`, content: "v=spf1 include:_spf.mx.cloudflare.net ~all" },
        { type: "TXT", name: `cf-bounce._domainkey.${cfSending.name}`, content: "v=DKIM1; p=abcd" },
        { type: "TXT", name: `_dmarc.${cfSending.name}`, content: "v=DMARC1; p=reject" },
      ] });
      if (path.endsWith(`/${tag}`) && method === "PATCH") {
        const body = JSON.parse(String(init?.body));
        expect(body).toEqual({ drop_suppressed_recipients: true });
        cfSending.drop = body.drop_suppressed_recipients;
        return json({ success: true, result: { tag, drop_suppressed_recipients: cfSending.drop } });
      }
      if (method === "POST") {
        cfSending.name = JSON.parse(String(init?.body)).name;
        cfSending.writes++;
        return json({ success: true, result: { tag, name: cfSending.name, enabled: cfSending.enabled } });
      }
      return json({ success: true, result: cfSending.name ? [{
        tag, name: cfSending.name, enabled: cfSending.enabled, drop_suppressed_recipients: cfSending.drop, preview_enabled: false,
      }] : [] });
    }
    const routePath = path.replace("/zones/zone-mail/email/routing", "");
    if (routePath === "") {
      if (routingError) return json({ success: false, errors: [routingError] }, 400);
      if (method === "PATCH") {
        const body = JSON.parse(String(init?.body));
        expect(body).toEqual({ support_subaddress: true });
        plusEnabled = body.support_subaddress;
        plusWrites++;
      }
      return json({ success: true, result: { enabled: routing.enabled, support_subaddress: plusEnabled } });
    }
    if (routePath === "/dns" && method === "POST") {
      const name = JSON.parse(String(init?.body)).name;
      enabledRoutingNames.push(name);
      if (!cloudflareRecords.some((record) => record.name === name && record.type === "MX")) {
        cloudflareRecords.push(
          ...[1, 2].map((n) => ({ id: "native-" + nextRecord++, name, type: "MX" as const, content: "route" + n + ".mx.cloudflare.net", priority: n * 10, ttl: 1 })),
          { id: "native-" + nextRecord++, name, type: "TXT", content: "v=spf1 include:_spf.mx.cloudflare.net ~all", ttl: 1 },
        );
      }
      routing.enabled = true;
      routing.enableWrites++;
      return json({ success: true });
    }
    if (routePath === "/dns") return json({ success: true, result: [
      { type: "MX", name: "@", content: "route1.mx.cloudflare.net", priority: 10 },
      { type: "MX", name: "@", content: "route2.mx.cloudflare.net", priority: 20 },
      { type: "TXT", name: "@", content: "v=spf1 include:_spf.mx.cloudflare.net ~all" },
    ] });
    if (routePath === "/rules") {
      if (method === "POST") {
        const rule = JSON.parse(String(init?.body));
        if (rule.matchers[0]?.value === failingAddress) throw new Error("Cloudflare is unavailable");
        addressRules.push({ ...rule, id: "rule-" + nextRecord++ });
      }
      return json({ success: true, result: addressRules });
    }
    if (routePath.startsWith("/rules/rule-") && method === "DELETE") {
      const index = addressRules.findIndex(rule => routePath === "/rules/" + rule.id);
      if (index < 0) return json({ success: false }, 404);
      return json({ success: true, result: addressRules.splice(index, 1)[0] });
    }
    if (routePath === "/rules/catch_all") {
      if (method === "PUT") {
        routing.worker = JSON.parse(String(init?.body)).actions[0].value[0];
        routing.ruleWrites++;
      }
      return json({ success: true, result: { enabled: Boolean(routing.worker), actions: [{ type: "worker", value: [routing.worker] }] } });
    }
    if ((path === "/zones/zone-acme/dns_records" || path === "/zones/zone-mail/dns_records") && method === "GET") {
      const name = url.searchParams.get("name.exact");
      return json({ success: true, result: cloudflareRecords.filter((record) => record.name === name), result_info: { total_pages: 1 } });
    }
    if ((path === "/zones/zone-acme/dns_records/batch" || path === "/zones/zone-mail/dns_records/batch") && method === "POST") {
      const batch = JSON.parse(String(init?.body));
      cloudflareBatches.push(batch);
      for (const { id } of batch.deletes) cloudflareRecords.splice(cloudflareRecords.findIndex((record) => record.id === id), 1);
      for (const patch of batch.patches) Object.assign(cloudflareRecords.find((record) => record.id === patch.id)!, patch);
      for (const post of batch.posts) cloudflareRecords.push({ ...post, id: `rec${nextRecord++}` });
      return json({ success: true, result: {} });
    }
    return json({ success: false, errors: [{ code: 7003, message: "No route" }] }, 404);
  }
  throw new Error(`Unexpected request to ${url}`);
}

// ---- fake SES ----------------------------------------------------------------
const sesIdentity = { created: false, verified: false, mailFromDomains: new Map<string, string>(), mailFromVerified: false };
const receiptRecipients: { id: string; domain: string; target: unknown }[] = [];
const fakeAws = {
  receivingSupported: true,
  async domainIdentity(domain: string, create: boolean) {
    if (create) sesIdentity.created = true;
    if (!sesIdentity.created) return null;
    return {
      domain, verified: sesIdentity.verified, status: sesIdentity.verified ? "SUCCESS" : "PENDING",
      mailFrom: { domain: sesIdentity.mailFromDomains.get(domain) ?? null, status: sesIdentity.mailFromVerified ? "SUCCESS" : "PENDING" },
      records: [{ type: "CNAME" as const, name: `tok1._domainkey.${domain}`, value: "tok1.dkim.amazonses.com" }],
    };
  },
  async ensureMailFrom(domain: string, name: string) { sesIdentity.mailFromDomains.set(domain, name); },
  async activateReceiving(id: string, domain: string, target: unknown) { receiptRecipients.push({ id, domain, target }); },
  close() {},
} as unknown as AwsSetupClient;

let connection: DbClient;
let providers: ProviderService;
let authz: AuthzService;
let domainService: DomainService;
let setup: DomainSetupService;
let inboxes: InboxService;

async function confirmInbound(actor: ActorContext, organizationId: string, domainId: string, providerId: string) {
  const mail = new MessageService(connection.db, authz, new MemoryStreamingStorage());
  const tests = new MailDeliveryTest(connection.db, authz, mail);
  const inbox = await inboxes.create(actor, organizationId, { domainId, localPart: "verify" });
  const token = "ABCDEF2345";
  await mail.ingest({
    inboxId: inbox.id, organizationId, providerConnectionId: providerId, providerMessageKey: crypto.randomUUID(),
    raw: await composeMimeBytes({ from: { address: "other@example.net" }, to: [{ address: inbox.email }],
      subject: "OpenAgentInbox delivery test " + token, text: "probe" }),
  });
  expect((await tests.status(actor, organizationId, { inboxId: inbox.id, token: "XXXXXXXXXX" })).received).toBe(false);
  expect((await tests.status(actor, organizationId, { inboxId: inbox.id, token })).received).toBe(true);
}

beforeAll(async () => {
  connection = createDbClient({ pglite: new PGlite() });
  await runMigrations(connection.db);
  const { db } = connection;
  await db.insert(user).values([
    { id: "d-owner", name: "Owner", email: "d-owner@example.com" },
    { id: "d-other", name: "Other", email: "d-other@example.com" },
    { id: "d-viewer", name: "Viewer", email: "d-viewer@example.com" },
    { id: "d-admin", name: "Admin", email: "d-admin@example.com" },
  ]);
  await db.insert(organization).values([
    { id: "dom-a", name: "Domains A", slug: "domains-a" },
    { id: "dom-b", name: "Domains B", slug: "domains-b" },
  ]);
  await db.insert(member).values([
    { id: "d-owner", organizationId: "dom-a", userId: "d-owner", role: "owner" },
    { id: "d-other", organizationId: "dom-b", userId: "d-other", role: "owner" },
    { id: "d-viewer", organizationId: "dom-a", userId: "d-viewer", role: "viewer" },
    { id: "d-admin", organizationId: "dom-b", userId: "d-admin", role: "admin" },
  ]);
  authz = new AuthzService(db, {
    async verifySession() { return null; }, async verifyApiKey() { return null; }, async verifyOAuthToken() { return null; },
  });
  providers = new ProviderService(db, authz, { encryptionKey });
  domainService = new DomainService(db, authz, { dns, zoneOwnership: (domain) => setup.zoneOwnership(domain) });
  setup = new DomainSetupService(db, authz, providers, domainService, {
    confirmationSecret: "domain-setup-test-secret", encryptionKey, dns, fetch: fakeFetch, createAwsClient: () => fakeAws,
  });
  inboxes = new InboxService(db, authz, setup);

  ns.set("acme.com", ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"]);
  mx.set("acme.com", [{ exchange: "aspmx.l.google.com", priority: 1 }]);
  txt.set("acme.com", [["v=spf1 include:_spf.google.com ~all"]]);
  txt.set("send.acme.com", [["v=spf1 include:mailer.example.net ~all"]]);
});

afterAll(async () => {
  await connection?.close();
});

describe("mergeSpfMechanisms", () => {
  test("adds missing mechanisms before the final all and keeps existing senders", () => {
    expect(mergeSpfMechanisms("v=spf1 include:_spf.google.com ~all", "v=spf1 include:amazonses.com ~all"))
      .toBe("v=spf1 include:_spf.google.com include:amazonses.com ~all");
    expect(mergeSpfMechanisms("\"v=spf1 include:amazonses.com -all\"", "v=spf1 include:amazonses.com ~all"))
      .toBe("v=spf1 include:amazonses.com -all");
    expect(mergeSpfMechanisms("v=spf1 a mx", "v=spf1 include:amazonses.com ~all")).toBe("v=spf1 a mx include:amazonses.com");
    expect(mergeSpfMechanisms("v=spf1 redirect=_spf.example.com", "v=spf1 include:x.example ~all"))
      .toBe("v=spf1 include:x.example redirect=_spf.example.com");
  });
});

test("exports only missing BIND records with absolute names and lists manual changes as comments", () => {
  const domain = "agents.example.com";
  const record = (type: SetupRecord["type"], name: string, value: string, group: SetupRecord["group"], state: SetupRecord["state"], priority?: number): SetupRecord => ({
    id: name, purpose: "ownership", group, provider: null, type, name, host: "", value, priority, state, current: [], optional: false,
  });
  const long = "a".repeat(255);
  const ok = record("TXT", `_verified.${domain}`, "already-live", "verification", "ok");
  const spf = record("TXT", domain, "v=spf1 include:_spf.example.net ~all", "sending", "update");
  const mx = record("MX", domain, "mx.example.net", "receiving", "replace", 10);
  const manualLines = [
    "; Not included — change these by hand in your DNS provider:",
    "; TXT agents.example.com. v=spf1 include:_spf.example.net ~all",
    ";   replace your existing SPF record with this value",
    "; MX agents.example.com. mx.example.net",
    ";   remove the other MX records at agents.example.com.",
  ];

  expect(toBindZoneFile(domain, [
    record("MX", `bounce.${domain}`, "bounce.example.net", "sending", "missing", 20),
    record("CNAME", `selector._domainkey.${domain}.`, "dkim.example.net.", "sending", "missing"),
    record("TXT", `_dmarc.${domain}`, "v=DMARC1; p=none", "sending", "missing"),
    record("TXT", `_openagentinbox.${domain}`, `${long}"z"`, "verification", "missing"),
    ok, spf, mx,
  ])).toEqual({
    content: [
      "$TTL 3600",
      "; Verification", `_openagentinbox.agents.example.com. IN TXT "${long}" "\\"z\\""`,
      "; Sending", "bounce.agents.example.com. IN MX 20 bounce.example.net.",
      "selector._domainkey.agents.example.com. IN CNAME dkim.example.net.",
      '_dmarc.agents.example.com. IN TXT "v=DMARC1; p=none"',
      ...manualLines, "",
    ].join("\n"),
    included: 4,
    manual: [spf, mx],
  });
  expect(toBindZoneFile(domain, [ok, spf, mx])).toEqual({
    content: ["$TTL 3600", ...manualLines, ""].join("\n"),
    included: 0,
    manual: [spf, mx],
  });
  for (const records of [[], [ok]]) {
    expect(toBindZoneFile(domain, records)).toEqual({
      content: "$TTL 3600\n; All required records are already in place.\n",
      included: 0,
      manual: [],
    });
  }
});

describe("DomainSetupService", () => {
  let domainId: string;
  let resendId: string;
  let sesId: string;

  test("rotates failed domain checks at limit one and continues a batch after a failure", async () => {
    const provider = await providers.create(owner, "dom-a", {
      driver: "resend", name: "Retry fixture", fields: { apiKey: resendKey },
    });
    const attempts: string[] = [];
    const failingDomains = new class extends DomainService {
      override async assertNameAvailable(name: string) {
        attempts.push(name);
        throw new Error("Temporary verification failure");
      }
    }(connection.db, authz, { dns });
    const retry = new DomainSetupService(connection.db, authz, providers, failingDomains, {
      confirmationSecret: "retry-fixture", dns, fetch: fakeFetch,
    });
    const names = ["retry-a.example.org", "retry-b.example.org"];
    try {
      await connection.db.insert(domains).values(names.map((name) => ({
        id: name, name, organizationId: "dom-a", sendProviderId: provider.id,
      })));
      expect(await retry.recheckPending(1)).toEqual({ checked: 1, becameReady: [] });
      expect(await retry.recheckPending(1)).toEqual({ checked: 1, becameReady: [] });
      expect(attempts).toEqual(names);
      attempts.length = 0;
      expect(await retry.recheckPending(2)).toEqual({ checked: 2, becameReady: [] });
      expect(attempts).toEqual(names);
    } finally {
      await connection.db.delete(domains).where(eq(domains.sendProviderId, provider.id));
      await connection.db.delete(providerConnections).where(eq(providerConnections.id, provider.id));
    }
  });

  test("links a Resend sending service, prepares the domain at Resend and lists every record it needs", async () => {
    domainId = (await domainService.create(owner, "dom-a", { name: "acme.com" })).id;
    resendId = (await providers.create(owner, "dom-a", {
      driver: "resend", name: "Resend", fields: { apiKey: resendKey },
    })).id;

    const view = await setup.link(owner, "dom-a", domainId, { providerId: resendId });
    expect(resendCreates).toEqual([{ name: "acme.com", capabilities: { sending: "enabled", receiving: "disabled" } }]);
    expect(view.services.sending).toMatchObject({ id: resendId, driver: "resend", status: "pending" });
    expect(view.services.receiving).toBeNull();
    expect(view.dnsHost).toMatchObject({ id: "cloudflare", url: "https://dash.cloudflare.com/" });
    expect(view.mailHost).toMatchObject({ id: "google" });
    expect(view.automation).toMatchObject({ provider: "cloudflare", state: "needsToken" });
    expect(view.ready).toBe(false);

    const byPurpose = (purpose: string) => view.records.filter((record) => record.purpose === purpose);
    expect(byPurpose("ownership")).toHaveLength(1);
    expect(byPurpose("ownership")[0]).toMatchObject({ group: "verification", state: "missing", host: "_openagentinbox" });
    expect(byPurpose("signing")[0]).toMatchObject({ group: "sending", type: "TXT", name: "resend._domainkey.acme.com", host: "resend._domainkey", state: "missing" });
    // The existing SPF record at send.acme.com is merged rather than replaced.
    expect(view.records.find((record) => record.type === "TXT" && record.name === "send.acme.com")).toMatchObject({
      purpose: "senderPolicy", state: "update",
      value: "v=spf1 include:mailer.example.net include:amazonses.com ~all",
      current: ["v=spf1 include:mailer.example.net ~all"],
    });
    expect(view.records.find((record) => record.type === "MX")).toMatchObject({ name: "send.acme.com", priority: 10, state: "missing" });
    expect(byPurpose("dmarc")[0]).toMatchObject({ group: "sending", optional: true, value: "v=DMARC1; p=none" });
    expect(JSON.stringify(view)).not.toContain(resendKey);

    const [summary] = await setup.summaries(owner, "dom-a");
    expect(summary).toMatchObject({ id: domainId, sending: { id: resendId, driver: "resend" }, receiving: null, dnsConnected: false });
    // Required records only: ownership, MX, SPF and DKIM. DMARC is recommended.
    expect(summary!.records).toEqual({ total: 4, verified: 0 });
  });

  test("keeps other workspaces and read-only members out", async () => {
    await expect(setup.view(otherOwner, "dom-b", domainId)).rejects.toBeInstanceOf(NotFoundError);
    await expect(setup.view(otherOwner, "dom-a", domainId)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(setup.view(viewer, "dom-a", domainId)).rejects.toBeInstanceOf(ForbiddenError);
    const foreign = await providers.create(otherOwner, "dom-b", {
      driver: "resend", name: "Foreign", fields: { apiKey: resendKey },
    });
    await expect(setup.link(owner, "dom-a", domainId, { providerId: foreign.id })).rejects.toBeInstanceOf(ValidationError);
    await expect(setup.link(owner, "dom-a", domainId, { providerId: null, sendProviderId: foreign.id })).rejects.toBeInstanceOf(ValidationError);
    // A sending connection can't be chosen for receiving.
    await expect(setup.link(owner, "dom-a", domainId, { receiving: resendId })).rejects.toBeInstanceOf(ValidationError);
  });

  test("reports action for a verified Resend domain with sending disabled", async () => {
    const domain = await domainService.create(owner, "dom-a", { name: "receive-only.example" });
    resendDomains.set("rd-no-send", {
      id: "rd-no-send", name: domain.name, status: "verified",
      capabilities: { sending: "disabled", receiving: "enabled" }, records: [],
    });
    const view = await setup.link(owner, "dom-a", domain.id, { providerId: resendId });
    expect(view.services.sending).toMatchObject({ status: "action", reason: "resendSendingOff" });
  });

  test("warns before moving mail away from the current mail host when SES receives", async () => {
    sesId = (await providers.create(owner, "dom-a", {
      driver: "ses", name: "SES receiving",
      fields: {
        region: "us-east-1", accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        inboundTopicArn: "arn:aws:sns:us-east-1:123456789012:inbound",
      },
    })).id;
    const view = await setup.link(owner, "dom-a", domainId, { providerId: sesId });
    expect(sesIdentity.created).toBe(true);
    expect(view.services.receiving).toMatchObject({ driver: "ses", status: "pending" });
    expect(view.records.find((record) => record.purpose === "receiving")).toMatchObject({
      type: "MX", name: "acme.com", value: "inbound-smtp.us-east-1.amazonaws.com", priority: 10, state: "replace",
      current: ["1 aspmx.l.google.com"],
    });
    expect(view.records.find((record) => record.type === "CNAME")).toMatchObject({ purpose: "signing", provider: "ses", state: "missing" });
    expect(view.replacesMailHost).toBe(true);
  });

  test("plans to replace null MX without warning about moving mail", async () => {
    const provider = await providers.create(owner, "dom-a", {
      driver: "ses", name: "SES null MX",
      fields: {
        region: "us-east-1", accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        inboundTopicArn: "arn:aws:sns:us-east-1:123456789012:inbound",
      },
    });
    const domain = await domainService.create(owner, "dom-a", { name: "no-mail.example" });
    await setup.link(owner, "dom-a", domain.id, { providerId: provider.id });

    for (const exchange of [".", ""]) {
      mx.set(domain.name, [{ exchange, priority: 0 }]);
      const view = await setup.check(owner, "dom-a", domain.id);
      expect(view.records.find((record) => record.type === "MX" && record.name === domain.name))
        .toMatchObject({ state: "replace", current: ["0 ."] });
      expect(view.mailHost).toBeNull();
      expect(view.replacesMailHost).toBe(false);
    }
  });

  test("rejects split services and reuses a Resend domain on page two", async () => {
    const domain = await domainService.create(owner, "dom-a", { name: "split.example" });
    const resendProvider = await providers.create(owner, "dom-a", {
      driver: "resend", name: "Dual-capability Resend",
      fields: { apiKey: resendKey, webhookSecret: `whsec_${Buffer.alloc(32, 1).toString("base64")}` },
    });
    const requests: string[] = [];
    const splitSetup = new DomainSetupService(connection.db, authz, providers, domainService, {
      confirmationSecret: "domain-setup-test-secret", encryptionKey, dns, createAwsClient: () => fakeAws,
      async fetch(input, init) {
        const url = new URL(input);
        requests.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
        if (url.pathname === "/domains" && !url.searchParams.has("after")) {
          expect(url.searchParams.get("limit")).toBe("100");
          return json({ has_more: true, data: [{ id: "other-domain", name: "other.example" }] });
        }
        if (url.pathname === "/domains" && url.searchParams.get("after") === "other-domain") {
          return json({ has_more: false, data: [{ id: "split-domain", name: domain.name }] });
        }
        expect(url.pathname).toBe("/domains/split-domain");
        return json({
          id: "split-domain", name: domain.name, status: "verified",
          capabilities: { sending: "enabled", receiving: "enabled" },
          records: [
            { record: "Receiving", name: "@", type: "MX", value: "inbound.resend.com", priority: 10 },
            { record: "SPF", name: "send", type: "MX", value: "feedback-smtp.us-east-1.amazonses.com", priority: 10 },
            { record: "SPF", name: "send", type: "TXT", value: "v=spf1 include:amazonses.com ~all" },
            { record: "DKIM", name: "resend._domainkey", type: "TXT", value: "p=key" },
          ],
        });
      },
    });
    await expect(splitSetup.link(owner, "dom-a", domain.id, { receiving: sesId, sending: resendProvider.id }))
      .rejects.toBeInstanceOf(ValidationError);
    expect(requests).toEqual([]);
    const view = await splitSetup.link(owner, "dom-a", domain.id, { providerId: resendProvider.id });
    expect(view.domain).toMatchObject({ receiveProviderId: resendProvider.id, sendProviderId: resendProvider.id });
    expect(view.services.sending?.status).toBe("ready");
    expect(view.services.receiving?.status).toBe("ready");
    expect(requests).toContain("GET /domains?limit=100&after=other-domain");
    expect(view.records.filter(({ provider }) => provider === "resend").map(({ type, host }) => [type, host])).toEqual([
      ["MX", "@"], ["MX", "send"], ["TXT", "send"], ["TXT", "resend._domainkey"],
    ]);
  });

  test("adds the verified domain recipient to the linked SES provider", async () => {
    expect(receiptRecipients).toEqual([]);
    sesIdentity.verified = true;
    const view = await setup.link(owner, "dom-a", domainId, { providerId: sesId });
    expect(view.services.receiving?.status).toBe("ready");
    expect(receiptRecipients).toEqual([{ id: sesId, domain: "acme.com",
      target: { topicArn: "arn:aws:sns:us-east-1:123456789012:inbound", bucket: undefined, objectPrefix: undefined },
    }]);
    sesIdentity.verified = false;
  });

  test("connects a Cloudflare token and only changes MX after the reviewed confirmation", async () => {
    expect(await setup.connectCloudflare(owner, "dom-a", domainId, { apiToken: "cf-wrong-token-abcdefghijklmnop" }))
      .toEqual({ ok: false, problem: "invalidToken" });
    const connected = await setup.connectCloudflare(owner, "dom-a", domainId, { apiToken: cloudflareToken });
    expect(connected.ok).toBe(true);
    if (!connected.ok) throw new Error("not connected");
    expect(connected.view.automation?.state).toBe("ready");
    expect(connected.view.domain.dnsConnected).toBe(true);
    expect(JSON.stringify(connected.view)).not.toContain(cloudflareToken);
    const [row] = await connection.db.select().from(domains).where(eq(domains.id, domainId));
    expect(row?.dnsCredentials?.encrypted).toStartWith("v1:");
    expect(JSON.stringify(row)).not.toContain(cloudflareToken);

    cloudflareRecords.push({ id: "google-mx", type: "MX", name: "acme.com", content: "aspmx.l.google.com", priority: 1, ttl: 1 });
    const review = await setup.autoConfigure(owner, "dom-a", domainId, {});
    expect(review.status).toBe("needsConfirmation");
    if (review.status !== "needsConfirmation") throw new Error("expected a review");
    expect(review.changes).toContainEqual(expect.objectContaining({ action: "update", before: expect.objectContaining({ id: "google-mx" }) }));
    expect(cloudflareBatches).toHaveLength(0);

    // A forged token is refused and nothing is written.
    const forged = await setup.autoConfigure(owner, "dom-a", domainId, { confirmationToken: "forged", expiresAt: review.expiresAt });
    expect(forged.status).toBe("changed");
    expect(cloudflareBatches).toHaveLength(0);

    const applied = await setup.autoConfigure(owner, "dom-a", domainId, { confirmationToken: review.confirmationToken, expiresAt: review.expiresAt });
    expect(applied.status).toBe("applied");
    expect(cloudflareBatches).toHaveLength(1);
    const names = cloudflareRecords.map((record) => `${record.type} ${record.name} ${record.content}`);
    expect(names).toContain("MX acme.com inbound-smtp.us-east-1.amazonaws.com");
    expect(names).not.toContain("MX acme.com aspmx.l.google.com");
    expect(names).toContain("CNAME tok1._domainkey.acme.com tok1.dkim.amazonses.com");
    expect(names).toContain("TXT bounce.acme.com v=spf1 include:amazonses.com ~all");
    expect(names.some((name) => name.startsWith("TXT _openagentinbox.acme.com "))).toBe(true);

    expect((await setup.disconnectDns(owner, "dom-a", domainId)).domain.dnsConnected).toBe(false);
  });

  test("verifies domain ownership once live DNS matches and creates an inbox on the linked domain", async () => {
    for (const record of cloudflareRecords) {
      if (record.type === "MX") mx.set(record.name, [...(record.name === "acme.com" ? [] : mx.get(record.name) ?? []), { exchange: record.content, priority: record.priority ?? 10 }]);
      else if (record.type === "CNAME") cname.set(record.name, [record.content]);
      else txt.set(record.name, [...(txt.get(record.name) ?? []).filter(([value]) => !/^v=spf1/.test(value ?? "") || !/^v=spf1/.test(record.content)), [record.content]]);
    }
    sesIdentity.created = true;
    resendDomains.get("rd-1")!.status = "verified";
    const view = await setup.check(owner, "dom-a", domainId);
    expect(view.records.filter((record) => !record.optional && record.state !== "ok")).toEqual([]);
    // SES still reports the identity as pending, so the domain waits for it.
    expect(view.services.receiving?.status).toBe("pending");
    expect(view.ready).toBe(false);

    const inbox = await inboxes.create(owner, "dom-a", { domainId, localPart: "hello" });
    expect(inbox).toMatchObject({ domainId, email: "hello@acme.com" });
    expect(view.domain).toMatchObject({ receiveProviderId: sesId, sendProviderId: sesId, status: "verified" });
    await expect(domainService.remove(owner, "dom-a", domainId)).rejects.toThrow("Domain still has inboxes");
    const aliasDomain = await domainService.create(owner, "dom-a", { name: "alias.acme.com" });
    txt.set("_openagentinbox.alias.acme.com", [[aliasDomain.dnsRecords[0]!.value]]);
    await domainService.verify(owner, "dom-a", aliasDomain.id);
    await inboxes.addAlias(owner, inbox.id, { domainId: aliasDomain.id, localPart: "contact" });
    await expect(domainService.remove(owner, "dom-a", aliasDomain.id)).rejects.toThrow("Domain still has inboxes");

  });

  test("Resend DKIM and absolute MX targets verify consistently in setup and standalone checks", async () => {
    const name = "resend-dns.example.org";
    const domain = await domainService.create(owner, "dom-a", { name });
    const provider = await providers.create(owner, "dom-a", {
      driver: "resend", name: "Resend DNS", fields: { apiKey: resendKey },
    });
    const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const dkim = "p=" + publicKey.export({ format: "der", type: "spki" }).toString("base64");
    const spf = "v=spf1 include:amazonses.com ~all";
    resendDomains.set("rd-dns", {
      id: "rd-dns", name, status: "verified", capabilities: { sending: "enabled", receiving: "disabled" },
      records: [
        { record: "SPF", type: "MX", name: "send", value: "FEEDBACK-SMTP.us-east-1.amazonses.com.", priority: 10, status: "verified" },
        { record: "SPF", type: "TXT", name: "send", value: spf, status: "verified" },
        { record: "DKIM", type: "TXT", name: "resend._domainkey", value: dkim, status: "verified" },
      ],
    });
    txt.set("_openagentinbox." + name, [[domain.dnsRecords[0]!.value]]);
    txt.set("send." + name, [[spf]]);
    mx.set("send." + name, [{ exchange: "feedback-smtp.us-east-1.amazonses.com", priority: 10 }]);
    await setup.link(owner, "dom-a", domain.id, { providerId: provider.id });
    const a = dkim.slice(0, 255), b = dkim.slice(255);
    expect([a.length, b.length]).toEqual([255, 139]);
    for (const { answers, ready } of [
      { answers: [[a, b]], ready: true },
      { answers: [[a], [b]], ready: true },
      { answers: [["other"], [a], [b], ["unrelated"]], ready: true },
      { answers: [[dkim], ["other"]], ready: true },
      { answers: [[dkim.slice(0, 200)], [dkim.slice(200)]], ready: false },
      { answers: [[a], ["other"], [b]], ready: false },
    ]) {
      txt.set("resend._domainkey." + name, answers);
      const view = await setup.check(owner, "dom-a", domain.id);
      expect(view.ready).toBe(ready);
      expect(view.progress).toEqual({ total: 4, verified: ready ? 4 : 3 });
      const verified = await domainService.verify(owner, "dom-a", domain.id);
      expect(verified.dnsRecords.find(row => row.type === "MX")?.status).toBe("verified");
      expect(verified.dnsRecords.find(row => row.name.startsWith("resend."))?.status).toBe(ready ? "verified" : "failed");
      const summary = (await setup.summaries(owner, "dom-a")).find(row => row.id === domain.id);
      expect(summary).toMatchObject({ setupReady: ready, records: view.progress });
    }
    await domainService.remove(owner, "dom-a", domain.id);
    await providers.remove(owner, "dom-a", provider.id);
    resendDomains.delete("rd-dns");
  });

  test("Cloudflare apex uses provider readiness for both lanes and the list before the first inbox", async () => {
    const name = "daokuan.dev";
    const bounce = "cf-bounce." + name;
    const domain = await domainService.create(owner, "dom-a", { name });
    const provider = await providers.create(owner, "dom-a", {
      driver: "cloudflare", name: "Cloudflare apex", fields: {
        accountId: routeZone.account.id, apiToken: cloudflareToken, workerName: "mail-worker", webhookSecret: "cf".repeat(32),
      },
    });
    const spf = "v=spf1 include:_spf.mx.cloudflare.net ~all";
    const dkim = "v=DKIM1; h=sha256; k=rsa; p=".padEnd(420, "A");
    const exchanges = [16, 25, 74].map((priority, index) => ({ exchange: `route${index + 1}.mx.cloudflare.net`, priority }));
    const records = (host: string, selector: string) => [
      ...exchanges.map(({ exchange, priority }) => ({ type: "MX", name: host, content: exchange + ".", priority })),
      { type: "TXT", name: host, content: spf },
      { type: "TXT", name: selector + "._domainkey." + name, content: dkim },
    ];
    // Bun 1.4.4 exposes each chunk as a separate answer for both 420-byte DKIM TXT records.
    for (const selector of ["cf2024-1", "cf-bounce"]) {
      txt.set(selector + "._domainkey." + name, [[dkim.slice(0, 255)], [dkim.slice(255)]]);
    }
    for (const host of [name, bounce]) {
      mx.set(host, exchanges);
      txt.set(host, [[spf]]);
    }
    txt.set("_dmarc." + name, [["v=DMARC1; p=reject"]]);
    let status = "ready";
    let enabled = true;
    const probes: string[] = [];
    let webhookStatus = 401;
    let originUnavailable = false;
    const service = new DomainSetupService(connection.db, authz, providers, domainService, {
      confirmationSecret: "apex", encryptionKey, dns,
      publicOrigin: async () => {
        if (originUnavailable) throw new Error("Origin unavailable");
        return "https://app.example.org";
      },
      async fetch(input, init) {
        if (new URL(input).hostname === "app.example.org") {
          probes.push(String(input));
          return new Response(null, { status: webhookStatus,
            headers: webhookStatus === 403 ? { "cf-mitigated": "challenge" } : { server: "cloudflare" } });
        }
        const path = new URL(input).pathname;
        const ok = (result: unknown) => json({ success: true, result });
        if (path.endsWith("/zones")) return ok([{ ...routeZone, name }]);
        if (path.endsWith("/email/routing")) return ok({ enabled: true, status, support_subaddress: true });
        if (path.endsWith("/email/routing/dns")) return ok(records("@", "cf2024-1"));
        if (path.endsWith("/rules/catch_all")) return ok({ enabled: false, actions: [] });
        if (path.endsWith("/rules")) return ok(["old", "test"].map(local => ({
          enabled: true, matchers: [{ type: "literal", field: "to", value: local + "@" + name }],
          actions: [{ type: "worker", value: ["mail-worker"] }],
        })));
        if (path.endsWith("/sending/limits")) return ok({ recipient_mode: "arbitrary" });
        if (path.endsWith("/sending/subdomains")) return ok([{
          name, enabled, tag: "sending", drop_suppressed_recipients: true, preview_enabled: false,
        }]);
        if (path.endsWith("/subdomains/sending/dns")) return ok(records(bounce, "cf-bounce"));
        return fakeFetch(input, init);
      },
    });
    const summary = async () => (await service.summaries(owner, "dom-a")).find(row => row.id === domain.id)!;
    const view = await service.link(owner, "dom-a", domain.id, { providerId: provider.id });
    expect(view.native).toContainEqual(expect.objectContaining({ key: "addressRules", value: 2 }));
    expect(view.native).toContainEqual(expect.objectContaining({ key: "routingMode", value: "addresses" }));
    expect(view.records).toHaveLength(10);
    expect(view.progress).toEqual((await summary()).records);
    expect(view.services.receiving?.status).toBe("ready");
    expect(view.services.sending?.status).toBe("ready");
    expect({ missing: view.records.filter(r => r.state !== "ok").map(r => r.name), counts: (await summary()).records, ready: view.ready })
      .toEqual({ missing: [], counts: { total: 10, verified: 10 }, ready: true });
    expect((await summary()).setupReady).toBe(true);
    expect(view.native).toContainEqual(expect.objectContaining({ key: "webhookEndpoint", role: "receive", state: "ok" }));
    for (const [code, issue] of [[403, "challenged"], [522, "unreachable"], [404, "unexpected"]] as const) {
      probes.length = 0;
      webhookStatus = code;
      const blocked = await service.check(owner, "dom-a", domain.id);
      expect(probes).toEqual(["https://app.example.org/webhooks/providers/" + provider.id]);
      expect(blocked.native).toContainEqual(expect.objectContaining({
        key: "webhookEndpoint", role: "receive", host: "app.example.org", state: "action", issue,
      }));
      expect(blocked.services.receiving?.status).toBe("action");
      expect(blocked.services.sending?.status).toBe("ready");
      expect(blocked.ready).toBe(false);
      expect((await summary()).setupReady).toBe(false);
    }
    originUnavailable = true;
    probes.length = 0;
    const unavailable = await service.check(owner, "dom-a", domain.id);
    expect(probes).toHaveLength(0);
    expect(unavailable.native).toContainEqual(expect.objectContaining({
      key: "webhookEndpoint", state: "action", issue: "unreachable",
    }));
    expect(unavailable.services.receiving?.status).toBe("action");
    expect(unavailable.services.sending?.status).toBe("ready");
    expect(unavailable.ready).toBe(false);
    originUnavailable = false;
    webhookStatus = 401;
    expect((await service.check(owner, "dom-a", domain.id)).ready).toBe(true);
    status = "misconfigured";
    expect((await service.check(owner, "dom-a", domain.id)).ready).toBe(false);
    expect((await summary()).setupReady).toBe(false);
    status = "ready";
    enabled = false;
    expect((await service.check(owner, "dom-a", domain.id)).ready).toBe(false);
    enabled = true;
    mx.delete(name);
    mx.delete(bounce);
    expect((await service.check(owner, "dom-a", domain.id)).ready).toBe(true);
    const verifier = new DomainService(connection.db, authz, { dns, zoneOwnership: row => service.zoneOwnership(row) });
    await verifier.verify(owner, "dom-a", domain.id);
    expect(await summary()).toMatchObject({ setupReady: true, records: { total: 10, verified: 10 } });
    await service.link(owner, "dom-a", domain.id, { providerId: null });
    await providers.remove(owner, "dom-a", provider.id);
  });

  test("only Email Routing provisions a clean apex and conflicts block before any write", async () => {
    const name = "clean.example";
    const domain = await domainService.create(owner, "dom-a", { name });
    const provider = await providers.create(owner, "dom-a", {
      driver: "cloudflare", name: "Clean apex", fields: {
        accountId: routeZone.account.id, apiToken: cloudflareToken, webhookSecret: "cf".repeat(32),
      },
    });
    const service = new DomainSetupService(connection.db, authz, providers, domainService, {
      confirmationSecret: "apex", encryptionKey, dns,
      async fetch(input, init) {
        if (new URL(input).pathname.endsWith("/zones")) return json({ success: true, result: [{ ...routeZone, name }] });
        return fakeFetch(input, init);
      },
    });
    expect((await service.connectCloudflare(owner, "dom-a", domain.id, { apiToken: cloudflareToken })).ok).toBe(true);
    const before = cloudflareWrites.length;
    const view = await service.link(owner, "dom-a", domain.id, { providerId: provider.id, sendProviderId: null });
    expect(view.cloudflareRecords).toHaveLength(3);
    expect(view.automation).toBeNull();
    const [linked] = await connection.db.select().from(domains).where(eq(domains.id, domain.id));
    expect(linked?.dnsCredentials).toBeTruthy();
    expect(await service.cloudflareDns(linked!)).toBeNull();
    await expect(service.connectCloudflare(owner, "dom-a", domain.id, { apiToken: cloudflareToken })).rejects.toBeInstanceOf(ValidationError);
    for (const conflict of [
      { type: "MX", content: "mail.other.net", priority: 5 },
      { type: "TXT", content: "v=spf1 include:_spf.mx.cloudflare.net ~all" },
      { type: "CNAME", content: "other.net" },
    ] as const) {
      cloudflareRecords.push({ ...conflict, id: "conflict", name, ttl: 1 });
      const blocked = await service.autoConfigure(owner, "dom-a", domain.id, {});
      expect(blocked.view.services.receiving).toMatchObject({ status: "action", requiresDashboard: true });
      expect(blocked.view.cloudflareRecords).toEqual([]);
      cloudflareRecords.pop();
    }
    expect(cloudflareWrites).toHaveLength(before);
    expect((await service.autoConfigure(owner, "dom-a", domain.id, {})).status).toBe("applied");
    expect(cloudflareWrites.slice(before)).toEqual(["POST /zones/zone-mail/email/routing/dns"]);
    const mixed = await service.link(owner, "dom-a", domain.id, { providerId: provider.id, sendProviderId: resendId });
    expect(mixed.automation).toBeNull();
    expect(mixed.records.some(record => record.provider === "resend")).toBe(true);
    await service.autoConfigure(owner, "dom-a", domain.id, {});
    expect(cloudflareWrites.slice(before)).toEqual(["POST /zones/zone-mail/email/routing/dns"]);
    routing.enabled = false;
    routing.enableWrites = 0;
    await service.link(owner, "dom-a", domain.id, { providerId: null });
    await providers.remove(owner, "dom-a", provider.id);
  });

  test("foreign forward and Worker catch-alls only block setup when catch-all routing is needed", async () => {
    const name = "protected.example";
    const domain = await domainService.create(owner, "dom-a", { name });
    const provider = await providers.create(owner, "dom-a", {
      driver: "cloudflare", name: "Protected apex", fields: {
        accountId: routeZone.account.id, apiToken: cloudflareToken, workerName: "my-worker", webhookSecret: "cf".repeat(32),
      },
    });
    let action = { type: "forward", value: ["someone@example.net"] };
    const service = new DomainSetupService(connection.db, authz, providers, domainService, {
      confirmationSecret: "protected", encryptionKey, dns,
      publicOrigin: async () => "https://app.example.org",
      async fetch(input, init) {
        const path = new URL(input).pathname;
        if (path.startsWith("/webhooks/providers/")) return new Response(null, { status: 401 });
        if (path.endsWith("/zones")) return json({ success: true, result: [{ ...routeZone, name }] });
        if (path.endsWith("/rules/catch_all") && (init?.method ?? "GET") === "GET") {
          return json({ success: true, result: { enabled: true, actions: [action] } });
        }
        return fakeFetch(String(input).replace("/zone-mail/email/sending/", "/zone-acme/email/sending/"), init);
      },
    });
    routing.enabled = true;
    plusEnabled = true;
    const before = cloudflareWrites.length;
    await service.link(owner, "dom-a", domain.id, { providerId: provider.id, sendProviderId: null });
    for (action of [action, { type: "worker", value: ["other-worker"] }]) {
      for (const choice of [undefined, "addresses"] as const) {
        const checked = await service.check(owner, "dom-a", domain.id, choice);
        expect(checked.ready).toBe(true);
        expect(checked.services.receiving).toMatchObject({ status: "ready", reason: "cloudflareAwaitingAddresses" });
        expect(checked.native.some(row => row.state === "unknown")).toBe(false);
        expect(checked.native).toContainEqual(expect.objectContaining({ key: "routingMode", value: "addresses" }));
        expect(checked.native).toContainEqual(expect.objectContaining({ key: "catchAllTarget", state: "notNeeded", value: "conflict" }));
      }
      const blocked = await service.check(owner, "dom-a", domain.id, "all");
      expect(blocked.ready).toBe(false);
      expect(blocked.services.receiving).toMatchObject({
        status: "action", reason: "cloudflareCatchAllConflict", requiresDashboard: true,
      });
      expect(blocked.native.some(row => row.state === "unknown")).toBe(false);
      expect(blocked.native).toContainEqual(expect.objectContaining({ key: "routingMode", value: "catchAll" }));
      expect(blocked.native).toContainEqual(expect.objectContaining({ key: "catchAllTarget", state: "action", fix: "dashboard" }));
      expect(blocked.services.receiving?.canUseAddresses).toBe(true);
      for (const refreshed of [
        await service.view(owner, "dom-a", domain.id),
        await service.check(owner, "dom-a", domain.id, undefined, false),
        await service.check(owner, "dom-a", domain.id),
      ]) {
        expect(refreshed.ready).toBe(false);
        expect(refreshed.services.receiving?.reason).toBe("cloudflareCatchAllConflict");
      }
      expect((await service.check(owner, "dom-a", domain.id, "addresses")).ready).toBe(true);
      expect((await service.check(owner, "dom-a", domain.id)).ready).toBe(true);
      expect(cloudflareWrites.slice(before)).toEqual([]);
    }
    // A first inbox must sync even without a saved routing choice or an existing literal rule.
    await connection.db.update(domains).set({ setupDetails: {} }).where(eq(domains.id, domain.id));
    const local = new InboxService(connection.db, authz, service);
    const inbox = await local.create(owner, "dom-a", { domainId: domain.id, localPart: "sales" });
    const alias = await local.addAlias(owner, inbox.id, { domainId: domain.id, localPart: "help" });
    expect(addressRules.slice(-2).map(rule => rule.matchers[0])).toEqual([inbox.email, "help@" + name].map(value => ({
      type: "literal", field: "to", value,
    })));
    expect((await service.check(owner, "dom-a", domain.id)).ready).toBe(true);
    const savedReady = async () => (await service.summaries(owner, "dom-a")).find(row => row.id === domain.id)?.setupReady;
    expect(await savedReady()).toBe(true);
    await local.update(owner, inbox.id, { isCatchAll: true });
    expect(await savedReady()).toBe(false);
    await local.update(owner, inbox.id, { isCatchAll: false });
    expect(await savedReady()).toBe(true);
    const routed = () => addressRules.flatMap(rule => rule.matchers.map(m => m.value))
      .filter(email => email.endsWith("@" + name)).sort();
    await local.update(owner, inbox.id, { localPart: "billing" });
    expect(routed()).toEqual(["billing@" + name, "help@" + name]);
    await local.updateAlias(owner, inbox.id, alias.id, { localPart: "contact" });
    expect(routed()).toEqual(["billing@" + name, "contact@" + name]);
    await local.updateAlias(owner, inbox.id, alias.id, { active: false });
    expect(routed()).toEqual(["billing@" + name]);
    await local.updateAlias(owner, inbox.id, alias.id, { active: true });
    expect(routed()).toEqual(["billing@" + name, "contact@" + name]);
    await local.update(owner, inbox.id, { active: false });
    expect(routed()).toEqual([]);
    await local.update(owner, inbox.id, { active: true });
    expect(routed()).toEqual(["billing@" + name, "contact@" + name]);
    await local.removeAlias(owner, inbox.id, alias.id);
    expect(routed()).toEqual(["billing@" + name]);
    await local.addAlias(owner, inbox.id, { domainId: domain.id, localPart: "help" });
    await local.update(owner, inbox.id, { isCatchAll: true });
    const both = await service.link(owner, "dom-a", domain.id, { providerId: provider.id, sendProviderId: provider.id });
    expect(both.services.sending?.reason).toBe("cloudflareManagesSending");
    expect(both.cloudflareRecords).toEqual([]);
    expect((await service.check(owner, "dom-a", domain.id)).services.receiving?.reason).toBe("cloudflareCatchAllConflict");
    await local.remove(owner, inbox.id);
    expect(routed()).toEqual([]);
    expect(cloudflareWrites.slice(before).every(write => /^(POST .*\/rules|DELETE .*\/rules\/rule-\d+)$/.test(write))).toBe(true);
    action = { type: "drop", value: [] };
    const beforeReverse = cloudflareWrites.length;
    cloudflareRecords.push({ type: "CNAME", name: "cf-bounce." + name, content: "other.net", id: "clash", ttl: 1 });
    const reverse = await service.check(owner, "dom-a", domain.id, "all");
    expect(reverse.services.sending?.requiresDashboard).toBe(true);
    expect(cloudflareWrites.slice(beforeReverse)).toEqual([]);
    cloudflareRecords.pop();
    plusEnabled = false;
    routing.enabled = false;
    await domainService.remove(owner, "dom-a", domain.id);
    await providers.remove(owner, "dom-a", provider.id);
  });

  for (const scenario of ["concurrent renames", "403 during rename", "503 on create", "200 rules"] as const) {
    test(`Cloudflare address sync preserves routing and readiness under ${scenario}`, async () => {
      const name = "sync-" + scenario.replaceAll(" ", "-") + ".example";
      const domain = await domainService.create(owner, "dom-a", { name });
      const provider = await providers.create(owner, "dom-a", {
        driver: "cloudflare", name, fields: {
          accountId: routeZone.account.id, apiToken: cloudflareToken, workerName: "sync-worker", webhookSecret: "cf".repeat(32),
        },
      });
      let failed = false;
      let pause = false;
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const service = new DomainSetupService(connection.db, authz, providers, domainService, {
        confirmationSecret: "sync", encryptionKey, dns, createAwsClient: () => fakeAws,
        async fetch(input, init) {
          const path = new URL(input).pathname;
          const ok = (result: unknown) => json({ success: true, result, result_info: { total_pages: 1 } });
          if (path.endsWith("/zones")) {
            if (pause) {
              pause = false;
              entered.resolve();
              await resume.promise;
            }
            return ok([{ ...routeZone, name }]);
          }
          if (path.endsWith("/email/routing")) return ok({ enabled: true, status: "ready", support_subaddress: true });
          if (path.endsWith("/rules/catch_all")) {
            if (failed && scenario === "403 during rename") return json({ success: false, errors: [{ code: 10000 }] }, 403);
            return ok({ enabled: true, actions: [{ type: "forward", value: ["external@example.net"] }] });
          }
          if (failed && path.endsWith("/rules")) {
            if (scenario === "503 on create" && init?.method === "POST") return json({ success: false }, 503);
            if (scenario === "200 rules" && (init?.method ?? "GET") === "GET") {
              return ok([...addressRules, ...Array.from({ length: 199 }, (_, i) => ({
                id: "manual-" + i, enabled: true, matchers: [{ type: "literal", field: "to", value: `user${i}@${name}` }],
                actions: [{ type: "forward", value: ["external@example.net"] }],
              }))]);
            }
          }
          return fakeFetch(input, init);
        },
      });
      const local = new InboxService(connection.db, authz, service);
      const routed = () => addressRules.flatMap(rule => rule.matchers.map(m => m.value)).filter(email => email.endsWith("@" + name));
      const details = async () => (await connection.db.select().from(domains).where(eq(domains.id, domain.id)))[0]!.setupDetails;
      expect((await service.link(owner, "dom-a", domain.id, { providerId: provider.id, sendProviderId: null })).ready).toBe(true);
      failed = scenario === "503 on create";
      const inbox = await local.create(owner, "dom-a", { domainId: domain.id, localPart: "original" });
      if (scenario === "concurrent renames") {
        pause = true;
        const first = local.update(owner, inbox.id, { localPart: "intermediate" });
        await entered.promise;
        const second = local.update(owner, inbox.id, { localPart: "final" });
        // PGlite has one connection. Let the second request queue without waiting for it to commit.
        const overtook = await Promise.race([second.then(() => true), Bun.sleep(50).then(() => false)]);
        resume.resolve();
        await Promise.all([first, second]);
        expect(overtook).toBe(false);
        expect((await local.get(owner, inbox.id)).email).toBe("final@" + name);
        expect(routed()).toEqual(["final@" + name]);
      } else {
        if (!failed) {
          failed = true;
          await local.update(owner, inbox.id, { localPart: "renamed" });
        }
        const reason = scenario === "200 rules" ? "cloudflareRuleLimit" : "vendorError";
        expect(await details()).toMatchObject({ setupReady: false, cloudflareAddressRetry: reason });
        expect(routed()).toEqual(scenario === "503 on create" ? [] : [inbox.email]);
        const view = await service.view(owner, "dom-a", domain.id);
        expect(view.ready).toBe(false);
        expect(view.services.receiving?.reason).toBe(reason);
        await service.recheckPending();
        expect(await details()).toMatchObject({ setupReady: false, cloudflareAddressRetry: reason });
        failed = false;
        await service.recheckPending();
        expect(routed()).toEqual([scenario === "503 on create" ? inbox.email : "renamed@" + name]);
      }
      expect((await details()).cloudflareAddressRetry).toBeUndefined();
      expect((await details()).setupReady).toBe(true);
      await local.remove(owner, inbox.id);
      await domainService.remove(owner, "dom-a", domain.id);
      await providers.remove(owner, "dom-a", provider.id);
    });
  }

  test("leaves existing MX and SPF untouched and verifies routing after Cloudflare resolves conflicts", async () => {
    const domain = await domainService.create(owner, "dom-a", { name: routeZone.name });
    const provider = await providers.create(owner, "dom-a", {
      driver: "cloudflare", name: "Cloudflare Mail", fields: {
        accountId: routeZone.account.id, apiToken: cloudflareToken, workerName: "mail-worker", webhookSecret: "cf".repeat(32),
      },
    });
    const existingSpf = "v=spf1 include:_spf.example.net ~all";
    txt.set(domain.name, [[existingSpf]]);
    mx.set(domain.name, [{ exchange: "route1.mx.cloudflare.net", priority: 10 }]);
    cloudflareRecords.push(
      { type: "MX", name: domain.name, content: "route1.mx.cloudflare.net", id: "correct-mx", priority: 10, ttl: 1 },
      { type: "TXT", name: domain.name, content: existingSpf, id: "existing-spf", ttl: 1 },
    );
    const view = await setup.link(owner, "dom-a", domain.id, { providerId: provider.id, sendProviderId: null });
    expect(view.services.receiving).toMatchObject({ reason: "cloudflareRoutingOff" });
    expect(view.records.filter(({ purpose }) => purpose === "receiving")).toHaveLength(2);
    expect(view.services.receiving?.requiresDashboard).toBe(true);
    const before = cloudflareBatches.length;
    await setup.autoConfigure(owner, "dom-a", domain.id, {});
    expect(routing.enableWrites).toBe(0);
    expect(routing.ruleWrites).toBe(0);
    expect(cloudflareBatches).toHaveLength(before);
    expect(view.domain.status).toBe("verified");
    expect(view.records.some(({ purpose }) => purpose === "ownership")).toBe(false);
    expect(cloudflareRecords.find((r) => r.id === "existing-spf")?.content).toBe(existingSpf);
    expect(cloudflareRecords.filter((r) => r.name === domain.name && r.type === "MX")).toHaveLength(1);
    // The administrator finished the conflict resolution in Cloudflare.
    routing.enabled = true;
    expect((await setup.check(owner, "dom-a", domain.id)).services.receiving?.reason).toBe("cloudflareRoutingChoice");
    await setup.check(owner, "dom-a", domain.id, "all");
    expect(routing).toEqual({ enabled: true, worker: "mail-worker", ruleWrites: 1, enableWrites: 0 });
    expect((await setup.view(owner, "dom-a", domain.id)).native).toContainEqual(expect.objectContaining({
      key: "subaddressing", state: "notNeeded",
    }));
    expect(plusWrites).toBe(0);
    await setup.check(owner, "dom-a", domain.id);
    expect(routing.ruleWrites).toBe(1);

    routing.worker = "existing-worker";
    expect((await setup.check(owner, "dom-a", domain.id, "all")).services.receiving?.reason).toBe("cloudflareCatchAllConflict");
    expect(routing.worker).toBe("existing-worker");
    routing.worker = "";
    expect((await setup.check(owner, "dom-a", domain.id, "addresses")).services.receiving).toMatchObject({
      status: "ready", reason: "cloudflareAwaitingAddresses",
    });
    await domainService.verify(owner, "dom-a", domain.id);
    const inbox = await inboxes.create(owner, "dom-a", { domainId: domain.id, localPart: "apex" });
    expect(addressRules.some((rule) => rule.matchers[0]?.value === inbox.email)).toBe(true);
    await setup.check(owner, "dom-a", domain.id, "all");
    expect(routing.worker).toBe("mail-worker");
    const catchAllInbox = await inboxes.create(owner, "dom-a", { domainId: domain.id, localPart: "catchall" });
    expect(addressRules.some((rule) => rule.matchers[0]?.value === catchAllInbox.email)).toBe(false);
    await setup.link(owner, "dom-a", domain.id, { providerId: null });
    await providers.remove(owner, "dom-a", provider.id);
  });

  test("onboards subdomain routing through the parent zone and installs only literal subdomain rules", async () => {
    const domain = await domainService.create(owner, "dom-a", { name: "agents.example.com" });
    const provider = await providers.create(owner, "dom-a", {
      driver: "cloudflare", name: "Subdomain mail", fields: {
        accountId: routeZone.account.id, apiToken: cloudflareToken, workerName: "subdomain-worker", webhookSecret: "cf".repeat(32),
      },
    });
    routing.enabled = true;
    routing.worker = "existing-apex-worker";
    plusEnabled = false;
    const priorWrites = plusWrites;
    const catchAllWrites = routing.ruleWrites;
    const view = await setup.link(owner, "dom-a", domain.id, { providerId: provider.id, sendProviderId: null });
    expect(view.services.receiving?.reason).toBe("cloudflareRoutingOff");
    const readOnly = await setup.view(owner, "dom-a", domain.id);
    expect(readOnly.native).toContainEqual(expect.objectContaining({ key: "routingMode", value: "addresses" }));
    expect(readOnly.native).toContainEqual(expect.objectContaining({ key: "subaddressing", state: "action", value: false, fix: "auto" }));
    expect(plusWrites).toBe(priorWrites);
    expect(view.records.filter((record) => record.type === "MX").map((record) => record.name)).toEqual([domain.name, domain.name]);
    expect(view.cloudflareRecords).toHaveLength(3);
    const before = cloudflareWrites.length;
    const applied = await setup.autoConfigure(owner, "dom-a", domain.id, {});
    expect(cloudflareWrites.slice(before)).toEqual(["POST /zones/zone-mail/email/routing/dns"]);
    expect(applied.status).toBe("applied");
    expect(applied).toMatchObject({ applied: 3, providerAdjusted: false });
    expect(view.domain.status).toBe("verified");
    expect(JSON.stringify(view.cloudflareRecords)).not.toContain("_openagentinbox.");
    expect((await domainService.get(owner, "dom-a", domain.id)).dnsRecords.some(r => r.name.startsWith("_openagentinbox."))).toBe(false);
    expect(enabledRoutingNames.at(-1)).toBe(domain.name);
    expect(plusWrites).toBe(priorWrites);
    expect(applied.view.plusApproval).toEqual({ providerId: provider.id, zoneId: routeZone.id });
    await setup.autoConfigure(owner, "dom-a", domain.id, { confirmPlus: applied.view.plusApproval });
    expect(plusWrites).toBe(priorWrites + 1);
    plusEnabled = false;
    const passive = await setup.check(owner, "dom-a", domain.id, undefined, false);
    expect(passive.native).toContainEqual(expect.objectContaining({ key: "subaddressing", state: "action", value: false }));
    expect(plusWrites).toBe(priorWrites + 1);
    await domainService.update(owner, "dom-a", domain.id, { subaddressing: false });
    const disabled = await setup.check(owner, "dom-a", domain.id);
    expect(disabled.native).toContainEqual(expect.objectContaining({ key: "subaddressing", state: "notNeeded" }));
    expect(plusWrites).toBe(priorWrites + 1);
    await domainService.update(owner, "dom-a", domain.id, { subaddressing: true });
    expect(applied.view.services.receiving).toMatchObject({ status: "ready", reason: "cloudflareAwaitingAddresses" });
    expect((await setup.check(owner, "dom-a", domain.id)).services.receiving).toMatchObject({
      status: "ready", reason: "cloudflareAwaitingAddresses",
    });
    await setup.link(owner, "dom-a", domain.id, { providerId: provider.id, sendProviderId: null });
    expect(plusWrites).toBe(priorWrites + 1);
    const zoneReview = await setup.view(owner, "dom-a", domain.id);
    const approval = { confirmPlus: zoneReview.plusApproval };
    for (const credential of ["apiKey", "oauth"] as const) {
      const scoped: ActorContext = {
        credential, userId: credential === "oauth" ? owner.userId : null, organizationId: "dom-a",
        scopes: ["domains:manage"], domainIds: [domain.id],
      };
      const unchanged = await setup.link(scoped, "dom-a", domain.id, { providerId: provider.id, sendProviderId: null });
      expect(unchanged.native).toContainEqual(expect.objectContaining({ key: "subaddressing", state: "action", fix: "dashboard" }));
      const restricted = await setup.autoConfigure(scoped, "dom-a", domain.id, approval);
      expect(restricted.status).toBe("changed");
      expect(restricted.view.native).toContainEqual(expect.objectContaining({ key: "subaddressing", state: "action", fix: "dashboard" }));
      expect(plusWrites).toBe(priorWrites + 1);
    }
    for (const confirmPlus of [{ providerId: "other", zoneId: routeZone.id }, { providerId: provider.id, zoneId: "other" }]) {
      expect((await setup.autoConfigure(owner, "dom-a", domain.id, { confirmPlus })).status).toBe("changed");
      expect(plusWrites).toBe(priorWrites + 1);
    }
    expect((await setup.autoConfigure(owner, "dom-a", domain.id, approval)).status).toBe("applied");
    expect(plusWrites).toBe(priorWrites + 2);
    expect((await setup.check(owner, "dom-a", domain.id, "all")).services.receiving).toMatchObject({
      status: "action", reason: "cloudflareSubdomainLiteralOnly",
    });
    expect(routing.worker).toBe("existing-apex-worker");
    expect(routing.ruleWrites).toBe(catchAllWrites);
    for (const record of view.records) {
      if (record.type === "TXT") txt.set(record.name, [[record.value]]);
    }
    mx.set(domain.name, view.records.filter((record) => record.type === "MX").map((record) => ({
      exchange: record.value, priority: record.priority!,
    })));
    await domainService.verify(owner, "dom-a", domain.id);
    const routedAddresses = () => addressRules.flatMap((rule) => rule.matchers.map(({ value }) => value))
      .filter((address) => address.endsWith(`@${domain.name}`)).sort();
    const inbox = await inboxes.create(owner, "dom-a", { domainId: domain.id, localPart: "hello" });
    expect(routedAddresses()).toEqual([inbox.email]);
    await inboxes.addAlias(owner, inbox.id, { domainId: domain.id, localPart: "support" });
    expect(routedAddresses()).toEqual(["hello@agents.example.com", "support@agents.example.com"]);
    const inactive = await inboxes.create(owner, "dom-a", { domainId: domain.id, localPart: "inactive", active: false });
    await inboxes.addAlias(owner, inactive.id, { domainId: domain.id, localPart: "inactive-alias" });
    expect(routedAddresses()).toEqual(["hello@agents.example.com", "support@agents.example.com"]);
    await inboxes.update(owner, inactive.id, { active: true });
    expect(routedAddresses()).toEqual([
      "hello@agents.example.com", "inactive-alias@agents.example.com", "inactive@agents.example.com", "support@agents.example.com",
    ]);
    expect((await setup.check(owner, "dom-a", domain.id, "addresses")).services.receiving?.reason).toBe("awaitingInboundTest");
    await setup.check(owner, "dom-a", domain.id);
    expect(routing.ruleWrites).toBe(catchAllWrites);
    await connection.db.insert(inboxRows).values(Array.from({ length: 197 }, (_, n) => ({
      domainId: domain.id, organizationId: "dom-a", email: `limit${n}@${domain.name}`,
    })));
    const limit = await setup.check(owner, "dom-a", domain.id, "addresses");
    expect(limit.services.receiving).toMatchObject({ status: "action", reason: "cloudflareRuleLimit" });
    expect(limit.native).toContainEqual(expect.objectContaining({ key: "addressRules", state: "action", value: 4 }));
    await setup.syncCloudflareAddresses("dom-a", domain.id);
    expect(routedAddresses()).toHaveLength(4);
    for (const [code, message, reason] of [
      [2008, "Non-Cloudflare MX records exist", "cloudflareNonCloudflareMx"],
      [0, "Maximum of 30 domains per zone exceeded", "cloudflareDomainLimit"],
    ] as const) {
      routingError = { code, message };
      const error = (await setup.view(owner, "dom-a", domain.id)).services.receiving;
      routingError = undefined;
      expect(error?.reason).toBe(reason);
      expect(error?.message).toBeUndefined();
    }
    await setup.link(owner, "dom-a", domain.id, { providerId: null });
    await providers.remove(owner, "dom-a", provider.id);
  });

  for (const scenario of ["changed MX priorities", "missing MX", "missing SPF", "missing DKIM"] as const) {
    test(`Cloudflare routing reads back actual records with ${scenario}`, async () => {
      routing.enabled = true;
      plusEnabled = true;
      const name = scenario.toLowerCase().replaceAll(" ", "-") + ".example.com";
      const domain = await domainService.create(owner, "dom-a", { name });
      const provider = await providers.create(owner, "dom-a", {
        driver: "cloudflare", name: "Routing " + scenario, fields: {
          accountId: routeZone.account.id, apiToken: cloudflareToken, workerName: "readback-worker", webhookSecret: "cf".repeat(32),
        },
      });
      const required = [
        ...[1, 2, 3].map((n) => ({ type: "MX", name: "@", content: `route${n}.mx.cloudflare.net`, priority: n * 10 })),
        { type: "TXT", name: "@", content: "v=spf1 include:_spf.mx.cloudflare.net ~all" },
        { type: "TXT", name: "cf2024-1._domainkey", content: "v=DKIM1; p=fixture" },
      ];
      let writes = 0;
      const service = new DomainSetupService(connection.db, authz, providers, domainService, {
        confirmationSecret: "routing-review", encryptionKey, dns,
        async fetch(input, init) {
          if (!new URL(input).pathname.endsWith("/email/routing/dns")) return fakeFetch(input, init);
          if (init?.method !== "POST") return json({ success: true, result: required });
          writes++;
          for (const record of required) {
            if (scenario === "missing MX" && record.content.startsWith("route3.")) continue;
            if (scenario === "missing SPF" && record.content.startsWith("v=spf1")) continue;
            if (scenario === "missing DKIM" && record.name.includes("_domainkey")) continue;
            const priority = "priority" in record ? record.priority + (scenario === "changed MX priorities" ? 7 : 0) : undefined;
            cloudflareRecords.push({
              ...record, name: record.name === "@" ? name : `${record.name}.${name}`, priority, ttl: 1, id: "native-" + nextRecord++,
            });
          }
          cloudflareRecords.push({ id: "other-" + nextRecord++, type: "TXT", name, content: "unrelated", ttl: 1 });
          return json({ success: true });
        },
      });
      await service.link(owner, "dom-a", domain.id, { providerId: provider.id, sendProviderId: null });
      expect(writes).toBe(0);
      const result = await service.autoConfigure(owner, "dom-a", domain.id, {});
      expect(writes).toBe(1);
      const adjusted = scenario === "changed MX priorities";
      const checked = await service.check(owner, "dom-a", domain.id);
      expect(checked.progress).toEqual({ total: 5, verified: adjusted ? 5 : 4 });
      expect(checked.ready).toBe(adjusted);
      expect(checked.records.filter(record => record.state !== "ok").map(record => record.name))
        .toEqual(adjusted ? [] : [scenario === "missing DKIM" ? `cf2024-1._domainkey.${name}` : name]);
      const summary = (await service.summaries(owner, "dom-a")).find(row => row.id === domain.id);
      expect(summary).toMatchObject({ setupReady: checked.ready, records: checked.progress });
      expect(result.status).toBe(adjusted ? "applied" : "needsReview");
      if (result.status !== "applied" && result.status !== "needsReview") throw new Error("Expected readback");
      expect(result.providerAdjusted).toBe(true);
      expect(result.provisionedRecords).toHaveLength(adjusted ? 5 : 4);
      expect(result.applied).toBe(result.provisionedRecords.length);
      expect(result.provisionedRecords.filter((row) => row.type === "MX").map((row) => row.priority))
        .toEqual(adjusted ? [17, 27, 37] : scenario === "missing MX" ? [10, 20] : [10, 20, 30]);
      expect(result.provisionedRecords.some((row) => row.name === `cf2024-1._domainkey.${name}`)).toBe(scenario !== "missing DKIM");
      expect(result.provisionedRecords.some((row) => row.content.startsWith("v=spf1"))).toBe(scenario !== "missing SPF");
      if (scenario === "missing DKIM") {
        expect(checked.services.receiving?.status).toBe("pending");
        const selector = { id: "dkim-" + nextRecord++, name: `cf2024-1._domainkey.${name}`, type: "TXT", content: "v=DKIM1; p=FIXTURE", ttl: 1 };
        cloudflareRecords.push(selector);
        expect((await service.check(owner, "dom-a", domain.id)).progress.verified).toBe(4);
        selector.content = '"v=DKIM1; p=fixture"';
        expect(await service.check(owner, "dom-a", domain.id)).toMatchObject({ ready: true, progress: { total: 5, verified: 5 } });
      }
      await service.link(owner, "dom-a", domain.id, { providerId: null });
      await providers.remove(owner, "dom-a", provider.id);
    });
  }

  test("keeps a new inbox when Cloudflare is unavailable and retries on an older verified domain", async () => {
    const domain = await domainService.create(owner, "dom-a", { name: "retry.example.com" });
    const provider = await providers.create(owner, "dom-a", {
      driver: "cloudflare", name: "Retry Cloudflare mail", fields: {
        accountId: routeZone.account.id, apiToken: cloudflareToken, workerName: "retry-worker", webhookSecret: "cf".repeat(32),
      },
    });
    await setup.link(owner, "dom-a", domain.id, { providerId: provider.id });
    expect((await domainService.verify(owner, "dom-a", domain.id)).status).toBe("verified");
    await connection.db.update(domains).set({ createdAt: new Date(Date.now() - 30 * 24 * 60 * 60_000) }).where(eq(domains.id, domain.id));

    const email = `retry@${domain.name}`;
    failingAddress = email;
    try {
      const inbox = await inboxes.create(owner, "dom-a", { domainId: domain.id, localPart: "retry" });
      expect((await inboxes.get(owner, inbox.id)).email).toBe(email);
      expect(addressRules.some((rule) => rule.matchers[0]?.value === email)).toBe(false);
    } finally {
      failingAddress = undefined;
    }
    await setup.recheckPending();
    expect(addressRules.some((rule) => rule.matchers[0]?.value === email)).toBe(true);
    await setup.link(owner, "dom-a", domain.id, { providerId: null });
    await providers.remove(owner, "dom-a", provider.id);
  });

  test("provisions and repairs one named SES account without registering domains", async () => {
    const ids: string[] = [];
    const subscriptions: string[] = [];
    let allowSubscribe = false;
    const aws = {
      async prepareSending(id: string) {
        ids.push(id);
        return { configurationSet: "account-set", topicArn: "arn:aws:sns:us-east-1:123456789012:events" };
      },
      async prepareReceiving(id: string) {
        ids.push(id);
        return { bucket: "account-inbound", objectPrefix: "inbound/", topicArn: "arn:aws:sns:us-east-1:123456789012:inbound" };
      },
      async subscribe(_topic: string, endpoint: string) {
        if (!allowSubscribe) throw Error("SNS unavailable");
        subscriptions.push(endpoint);
      },
      close() {},
    };
    const wizard = new ProviderSetupService(authz, providers, {
      publicOrigin: async () => "https://inbox.example.com", createAwsClient: () => aws as unknown as AwsSetupClient,
    });
    const before = await domainService.list(otherOwner, "dom-b");
    const existing = await providers.list(otherOwner, "dom-b");
    const provider = await providers.create(otherOwner, "dom-b", {
      driver: "ses", name: "Operations SES", fields: {
        region: "us-east-1", accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      },
    });
    const input = { connectionId: provider.id, receiving: true, sending: true };
    expect((await wizard.awsConnect(otherOwner, "dom-b", input)).status).toBe("partial");
    allowSubscribe = true;
    expect(await wizard.awsConnect(otherOwner, "dom-b", input)).toMatchObject({ connectionId: provider.id, status: "completed" });
    expect(ids).toEqual(Array(4).fill(provider.id));
    expect(subscriptions).toEqual(Array(2).fill(`https://inbox.example.com/webhooks/providers/${provider.id}`));
    expect(await providers.list(otherOwner, "dom-b")).toHaveLength(existing.length + 1);
    expect(await domainService.list(otherOwner, "dom-b")).toEqual(before);
  });

  test("SES repair recreates a missing managed delivery topic, persists it, and subscribes its webhook", async () => {
    const configurationSet = "openagentinbox-abcdef123456";
    const previousArn = "arn:aws:sns:us-east-1:123456789012:openagentinbox-events-abcdef123456";
    const newArn = "arn:aws:sns:us-east-1:123456789013:openagentinbox-events-abcdef123456";
    const calls: { name: string; input: Record<string, unknown> }[] = [];
    const sender = {
      async send(command: unknown) {
        const { constructor: { name }, input } = command as { constructor: { name: string }; input: Record<string, unknown> };
        calls.push({ name, input });
        if (name === "SetTopicAttributesCommand" && input.TopicArn === previousArn) {
          throw Object.assign(new Error("Topic does not exist"), { name: "NotFoundException", $metadata: { httpStatusCode: 404 } });
        }
        if (name === "CreateTopicCommand") return { TopicArn: newArn };
        if (name === "CreateConfigurationSetEventDestinationCommand") {
          throw Object.assign(new Error("Destination exists"), { name: "AlreadyExistsException" });
        }
        return {};
      },
    };
    const provider = await providers.create(owner, "dom-a", {
      driver: "ses", name: "Repair delivery topic", fields: {
        region: "us-east-1", accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        configurationSet, eventsTopicArn: previousArn,
      },
    });
    const wizard = new ProviderSetupService(authz, providers, {
      publicOrigin: async () => "https://inbox.example.com",
      createAwsClient: (credentials) => new AwsSetupClient(credentials, { sns: sender, sesv2: sender, ses: sender, s3: sender }),
    });
    const input = { connectionId: provider.id, receiving: false, sending: true };
    expect((await wizard.awsConnect(owner, "dom-a", input)).status).toBe("completed");
    expect((await providers.readConnectionSettings("dom-a", provider.id)).fields.eventsTopicArn).toBe(newArn);
    expect(calls).toContainEqual({ name: "CreateTopicCommand", input: { Name: "openagentinbox-events-abcdef123456" } });
    expect(calls).toContainEqual({ name: "UpdateConfigurationSetEventDestinationCommand", input: expect.objectContaining({
      ConfigurationSetName: configurationSet, EventDestination: expect.objectContaining({ SnsDestination: { TopicArn: newArn } }),
    }) });
    expect(calls).toContainEqual({ name: "SubscribeCommand", input: {
      TopicArn: newArn, Protocol: "https", Endpoint: `https://inbox.example.com/webhooks/providers/${provider.id}`, ReturnSubscriptionArn: true,
    } });
    calls.length = 0;
    expect((await wizard.awsConnect(owner, "dom-a", input)).status).toBe("completed");
    expect(calls.filter(({ name }) => name === "SetTopicAttributesCommand").map(({ input }) => input.TopicArn)).toEqual([newArn]);
    expect(calls.some(({ name }) => name === "CreateTopicCommand")).toBe(false);
  });

  test("pending zones cannot prove ownership and legacy manual domains upgrade on refresh", async () => {
    const provider = await providers.create(owner, "dom-a", {
      driver: "cloudflare", name: "Zone status", fields: {
        accountId: routeZone.account.id, apiToken: cloudflareToken, webhookSecret: "cf".repeat(32),
      },
    });
    const domain = await domainService.create(owner, "dom-a", { name: "legacy.example.com" });
    await connection.db.update(domains).set({ sendProviderId: provider.id, setupDetails: { manual: true } }).where(eq(domains.id, domain.id));
    const active = await setup.view(owner, "dom-a", domain.id);
    expect(active.domain.status).toBe("verified");
    expect(active.manual).toBe(false);
    expect(active.records.some(r => r.purpose === "ownership")).toBe(false);
    expect((await domainService.get(owner, "dom-a", domain.id)).dnsRecords).toHaveLength(0);
    routeZone.status = "pending";
    try {
      const pending = await setup.check(owner, "dom-a", domain.id);
      expect(pending.domain.status).toBe("failed");
      expect(pending.services.sending?.reason).toBe("cloudflareZoneInactive");
      expect(pending.ready).toBe(false);
    } finally {
      routeZone.status = "active";
    }
    const manual = await setup.link(owner, "dom-a", domain.id, { providerId: sesId, manual: true });
    expect(manual.records.some(r => r.purpose === "ownership")).toBe(true);
    expect(manual.domain.status).not.toBe("verified");
    await providers.remove(owner, "dom-a", provider.id);
  });

  test("manual Resend checks never write and reject partial or disabled capabilities", async () => {
    const domain = await domainService.create(owner, "dom-a", { name: "manual-resend.example" });
    const readOnly = new DomainSetupService(connection.db, authz, providers, domainService, {
      confirmationSecret: "readonly", encryptionKey, dns,
      async fetch(input, init) {
        if ((init?.method ?? "GET") !== "GET") throw new Error("Manual setup attempted a write");
        return fakeFetch(input, init);
      },
    });
    const record = { id: "rd-manual", name: domain.name, status: "partially_verified",
      capabilities: { sending: "enabled", receiving: "disabled" },
      records: [{ type: "TXT", name: "resend._domainkey", record: "DKIM", value: "p=key", status: "pending" }] };
    resendDomains.set(record.id, record);
    const view = await readOnly.link(owner, "dom-a", domain.id, { providerId: resendId, manual: true });
    expect(view.manual).toBe(true);
    expect(view.services.sending?.status).toBe("pending");
    record.status = "verified";
    expect((await readOnly.check(owner, "dom-a", domain.id)).services.sending?.status).toBe("pending");
    record.records[0]!.status = "verified";
    expect((await readOnly.check(owner, "dom-a", domain.id)).services.sending?.status).toBe("ready");
    record.capabilities.sending = "disabled";
    expect((await readOnly.check(owner, "dom-a", domain.id)).services.sending?.reason).toBe("resendSendingOff");
  });

  test("manual SES checks never install receipt rules or set MAIL FROM", async () => {
    const domain = await domainService.create(owner, "dom-a", { name: "manual-ses.example" });
    sesIdentity.verified = true;
    const view = await setup.link(owner, "dom-a", domain.id, { providerId: sesId, manual: true });
    expect(view.automation).toBeNull();
    expect(view.services.sending?.status).toBe("pending");
    await setup.check(owner, "dom-a", domain.id);
    expect(receiptRecipients.some((r) => r.domain === domain.name)).toBe(false);
    expect(sesIdentity.mailFromDomains.has(domain.name)).toBe(false);
    sesIdentity.verified = false;
  });

  test("lists public metadata without opening unrelated provider credentials", async () => {
    await connection.db.insert(providerConnections).values({
      organizationId: "dom-b", name: "Unrelated credentials", driver: "resend", enabled: false,
      capabilities: { receive: false, send: true, deliveryEvents: false }, encryptedConfig: { encrypted: "unreadable" },
    });
    const domain = await domainService.create(otherOwner, "dom-b", { name: "metadata.example" });
    const view = await setup.view(otherOwner, "dom-b", domain.id);
    expect(view.connections.find((row) => row.name === "Unrelated credentials"))
      .toMatchObject({ enabled: false, capabilities: { send: true } });
    expect(view.connections.some((row) => row.id === resendId)).toBe(false);
  });

  test("allows a shared pending name, then reserves it for the first workspace to verify", async () => {
    const name = "pending.example.org";
    const first = await domainService.create(owner, "dom-a", { name });
    const second = await domainService.create(otherOwner, "dom-b", { name: "PENDING.Example.ORG" });
    expect(second.id).not.toBe(first.id);
    await expect(domainService.create(owner, "dom-a", { name })).rejects.toBeInstanceOf(ConflictError);
    txt.set(`_openagentinbox.${name}`, [[first.dnsRecords[0]!.value], [second.dnsRecords[0]!.value]]);
    const results = await Promise.allSettled([
      domainService.verify(owner, "dom-a", first.id),
      domainService.verify(otherOwner, "dom-b", second.id),
    ]);
    const verified = results.find((result) => result.status === "fulfilled");
    const rejected = results.find((result) => result.status === "rejected");
    expect(verified?.value.status).toBe("verified");
    expect(rejected?.reason).toBeInstanceOf(ConflictError);
    if (verified?.value.id === second.id) {
      // Replace the losing claim, then confirm the verified name is unavailable for a new registration.
      await domainService.remove(owner, "dom-a", first.id);
      await expect(domainService.create(owner, "dom-a", { name })).rejects.toBeInstanceOf(ConflictError);
    } else {
      await domainService.remove(otherOwner, "dom-b", second.id);
      await expect(domainService.create(otherOwner, "dom-b", { name })).rejects.toBeInstanceOf(ConflictError);
    }
  });

  test("rejects a losing domain claim before all guided and Cloudflare vendor calls", async () => {
    const name = "conflict.acme.com";
    const first = await domainService.create(owner, "dom-a", { name });
    const second = await domainService.create(otherOwner, "dom-b", { name });
    const provider = await providers.create(otherOwner, "dom-b", {
      driver: "resend", name: "Conflict fixture", fields: { apiKey: resendKey },
    });
    await connection.db.update(domains).set({ sendProviderId: provider.id }).where(eq(domains.id, second.id));
    txt.set(`_openagentinbox.${name}`, [[first.dnsRecords[0]!.value]]);
    await domainService.verify(owner, "dom-a", first.id);
    let vendorCalls = 0;
    const guardedDomains = new DomainService(connection.db, authz, {
      dns,
      async cloudflare() { vendorCalls++; return null; },
    });
    const guardedSetup = new DomainSetupService(connection.db, authz, providers, guardedDomains, {
      confirmationSecret: "domain-setup-test-secret", encryptionKey, dns,
      async fetch() { vendorCalls++; return json({}, 500); },
    });
    const records = [{ type: "TXT" as const, name: "@", content: "test" }];
    for (const run of [
      () => guardedSetup.check(otherOwner, "dom-b", second.id),
      () => guardedSetup.link(otherOwner, undefined, second.id, { providerId: null }),
      () => guardedSetup.autoConfigure(otherOwner, "dom-b", second.id, {}),
      () => guardedSetup.connectCloudflare(otherOwner, "dom-b", second.id, { apiToken: cloudflareToken }),
      () => guardedSetup.view(otherOwner, "dom-b", second.id),
      () => guardedDomains.detectCloudflareZone(otherOwner, "dom-b", second.id),
      () => guardedDomains.previewCloudflare(otherOwner, "dom-b", second.id, records),
      () => guardedDomains.applyCloudflare(otherOwner, "dom-b", second.id, records),
    ]) {
      await expect(run()).rejects.toBeInstanceOf(ConflictError);
    }
    expect(vendorCalls).toBe(0);
    expect((await domainService.get(otherOwner, "dom-b", second.id)).sendProviderId).toBe(provider.id);
  });

  test("never borrows mail credentials for DNS-only setup", async () => {
    const provider = await providers.create(owner, "dom-a", {
      driver: "cloudflare", name: "DNS access", fields: { accountId: "acct-1", apiToken: cloudflareToken },
    });
    const subdomain = await domainService.create(owner, "dom-a", { name: "new.acme.com" });
    ns.set(subdomain.name, ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"]);
    expect((await setup.view(owner, "dom-a", subdomain.id)).automation?.state).toBe("needsToken");
    await providers.remove(owner, "dom-a", provider.id);
    expect((await setup.view(owner, "dom-a", subdomain.id)).automation?.state).toBe("needsToken");
    await expect(setup.link(owner, "dom-a", subdomain.id, { providerId: provider.id })).rejects.toBeInstanceOf(ValidationError);
  });

  test("enables both supported Resend capabilities and plans the returned MX", async () => {
    const domain = await domainService.create(otherOwner, "dom-b", { name: "receive.resend.example" });
    const provider = await providers.create(otherOwner, "dom-b", {
      driver: "resend", name: "Inbound Resend", fields: { apiKey: resendKey, webhookSecret: "whsec_" + "a".repeat(36) },
    });
    resendDomains.set("rd-receiving", {
      id: "rd-receiving", name: domain.name, status: "verified", capabilities: { sending: "disabled", receiving: "disabled" },
      records: [{ type: "MX", name: "@", value: "inbound-smtp.us-east-1.amazonaws.com", priority: 10 }],
    });
    const view = await setup.link(otherOwner, "dom-b", domain.id, { providerId: provider.id });
    expect(resendPatches).toContainEqual({ capabilities: { receiving: "enabled" } });
    expect(resendDomains.get("rd-receiving")?.capabilities).toEqual({ sending: "enabled", receiving: "enabled" });
    expect(view.services.receiving?.status).toBe("ready");
    expect(view.records.find((record) => record.type === "MX")).toMatchObject({ group: "receiving", purpose: "receiving", name: domain.name });
    expect(await setup.zoneFile(otherOwner, "dom-b", domain.id)).toMatchObject({ filename: `${domain.name}.zone` });
  });

  test("reviews Cloudflare sending onboarding, protects an existing bounce MX, and reads provisioned records", async () => {
    const domain = await domainService.create(owner, "dom-a", { name: "send-only.acme.com" });
    const provider = await providers.create(owner, "dom-a", {
      driver: "cloudflare", name: "Cloudflare Sending", fields: { accountId: "acct-1", apiToken: cloudflareToken },
    });
    cfSending.forbidden = true;
    try {
      const unpermitted = await setup.link(owner, "dom-a", domain.id, { providerId: provider.id });
      expect(unpermitted.services.sending).toMatchObject({ status: "action", reason: "cloudflareSendingPermission" });
    } finally {
      cfSending.forbidden = false;
    }
    expect((await setup.check(owner, "dom-a", domain.id)).services.sending?.status).toBe("pending");
    await setup.recheckPending();
    expect(cfSending.writes).toBe(0);
    for (const [mode, state] of [["verified_only", "action"], ["arbitrary", "ok"], ["", "unknown"], ["forbidden", "unknown"]] as const) {
      cfSending.recipientMode = mode;
      const view = await setup.view(owner, "dom-a", domain.id);
      expect(view.native).toContainEqual(expect.objectContaining({
        key: "recipientMode", role: "send", state, dashboardUrl: "https://dash.cloudflare.com/?to=/:account/email-service/sending",
      }));
      expect(view.services.sending?.status).toBe("pending");
    }
    cfSending.recipientMode = "verified_only";
    cfSending.previewErrors = [{ code: "dkim.conflict" }];
    expect((await setup.autoConfigure(owner, "dom-a", domain.id, {})).view.services.sending).toMatchObject({
      status: "action", reason: "cloudflareSendingPreview", previewErrors: ["dkim.conflict"],
    });
    cfSending.previewErrors = [{ code: "dkim.missing" }];
    const view = await setup.view(owner, "dom-a", domain.id);
    const bounce = `cf-bounce.${domain.name}`;
    const dmarc = `_dmarc.${domain.name}`;
    expect(view.cloudflareRecords).toEqual([
      { type: "MX", name: bounce, content: "route2.mx.cloudflare.net", priority: 37 },
      { type: "TXT", name: bounce, content: "v=spf1 include:_spf.mx.cloudflare.net ~all" },
      { type: "TXT", name: `custom._domainkey.${domain.name}`, content: "v=DKIM1; p=livePreviewKey" },
      { type: "TXT", name: dmarc, content: "v=DMARC1; p=reject;" },
    ]);
    expect(cfSending.writes).toBe(0);
    expect(view.services.sending?.previewErrors).toEqual(["dkim.missing"]);
    cloudflareRecords.push({ id: "existing-dmarc", type: "TXT", name: dmarc, content: '"v=DMARC1; p=none;"', ttl: 1 });
    const withPolicy = await setup.view(owner, "dom-a", domain.id);
    expect(withPolicy.cloudflareRecords).toEqual(view.cloudflareRecords?.filter(record => record.name !== dmarc));
    cloudflareRecords.pop();
    cloudflareRecords.push({ id: "delegated-dmarc", type: "CNAME", name: dmarc, content: "policy.example.net", ttl: 1 });
    expect((await setup.autoConfigure(owner, "dom-a", domain.id, {})).status).toBe("changed");
    cloudflareRecords.pop();
    expect(cfSending.writes).toBe(0);
    cloudflareRecords.push({ id: "foreign-bounce", type: "MX", name: `cf-bounce.${domain.name}`, content: "mx.example.net", priority: 5, ttl: 1 });
    expect((await setup.autoConfigure(owner, "dom-a", domain.id, {})).view.services.sending?.status).toBe("action");
    expect(cfSending.writes).toBe(0);
    cloudflareRecords.splice(cloudflareRecords.findIndex((record) => record.id === "foreign-bounce"), 1);
    cloudflareRecords.push({ id: "foreign-dkim", type: "TXT", name: `cf-bounce._domainkey.${domain.name}`, content: "p=prior", ttl: 1 });
    expect((await setup.autoConfigure(owner, "dom-a", domain.id, {})).status).toBe("changed");
    expect(cfSending.writes).toBe(0);
    cloudflareRecords.pop();
    const before = cloudflareWrites.length;
    const applied = await setup.autoConfigure(owner, "dom-a", domain.id, {});
    expect(cloudflareWrites.slice(before)).toEqual([
      "POST /zones/zone-acme/email/sending/subdomains",
      "PATCH /zones/zone-acme/email/sending/subdomains/test-sending-id",
    ]);
    expect(view.cloudflareRecords).toHaveLength(4);
    expect(applied).toMatchObject({
      status: "applied", providerAdjusted: true, applied: 5,
      provisionedRecords: [
        { type: "MX", name: bounce, content: "route1.mx.cloudflare.net", priority: 30 },
        { type: "MX", name: bounce, content: "route2.mx.cloudflare.net", priority: 31, ttl: 300 },
        { type: "TXT", name: bounce, content: "v=spf1 include:_spf.mx.cloudflare.net ~all" },
        { type: "TXT", name: `cf-bounce._domainkey.${domain.name}`, content: "v=DKIM1; p=abcd" },
        { type: "TXT", name: dmarc, content: "v=DMARC1; p=reject" },
      ],
    });
    expect(cfSending.writes).toBe(1);
    expect(applied.view.services.sending?.status).toBe("pending");
    expect(cfSending.drop).toBe(true);
    expect(applied.view.native).toContainEqual(expect.objectContaining({ key: "dropSuppressedRecipients", state: "ok", value: true }));
    expect(applied.view.native).toContainEqual(expect.objectContaining({ key: "previewEnabled", state: "ok", value: false }));
    expect(applied.view.native).toContainEqual(expect.objectContaining({ key: "sendingDomain", state: "action", value: false }));
    expect(applied.view.native).toContainEqual(expect.objectContaining({ key: "dmarc", state: "action", value: false }));
    txt.set(dmarc, [["v=DMARC1; p=reject;"]]);
    const active = await setup.view(owner, "dom-a", domain.id);
    expect(active.native).toContainEqual(expect.objectContaining({ key: "dmarc", state: "ok", value: true }));
    expect(applied.view.records.filter((record) => record.purpose === "returnPath")).toMatchObject([
      { type: "MX", priority: 30, group: "sending" }, { type: "MX", priority: 31, group: "sending" },
      { type: "TXT", group: "sending" },
    ]);
    expect(applied.view.records.filter((record) => record.purpose === "dmarc")).toHaveLength(0);
    expect(JSON.stringify(view.cloudflareRecords)).not.toContain("_openagentinbox.");
    const batches = cloudflareBatches.length;
    expect((await setup.autoConfigure(owner, "dom-a", domain.id, {})).status).toBe("done");
    expect(cloudflareBatches).toHaveLength(batches);
    cfSending.enabled = true;
    expect((await setup.check(owner, "dom-a", domain.id)).services.sending?.status).toBe("ready");
    expect(cfSending.writes).toBe(1);
  });

  test("Cloudflare sending reports an adjustment when only the provisioned TTL differs", async () => {
    const name = "ttl.acme.com";
    const domain = await domainService.create(owner, "dom-a", { name });
    const provider = await providers.create(owner, "dom-a", {
      driver: "cloudflare", name: "Sending TTL", fields: { accountId: "acct-1", apiToken: cloudflareToken },
    });
    const records = [
      { type: "MX", name: `cf-bounce.${name}`, content: "route1.mx.cloudflare.net", priority: 20, ttl: 300 },
      { type: "TXT", name: `cf-bounce.${name}`, content: "v=spf1 include:_spf.mx.cloudflare.net ~all" },
      { type: "TXT", name: `cf-bounce._domainkey.${name}`, content: "v=DKIM1; p=key" },
    ];
    const previous = { ...cfSending };
    const service = new DomainSetupService(connection.db, authz, providers, domainService, {
      confirmationSecret: "ttl-review", encryptionKey, dns,
      async fetch(input, init) {
        const path = new URL(input).pathname;
        if (path.endsWith("/subdomains/preview")) return json({ success: true, result: { records, errors: [] } });
        if (path.endsWith("/test-sending-id/dns")) return json({ success: true, result: [{ ...records[0], ttl: 600 }, ...records.slice(1)] });
        return fakeFetch(input, init);
      },
    });
    try {
      await service.link(owner, "dom-a", domain.id, { providerId: provider.id });
      expect((await service.view(owner, "dom-a", domain.id)).cloudflareRecords?.[0]?.ttl).toBe(300);
      const result = await service.autoConfigure(owner, "dom-a", domain.id, {});
      expect(result).toMatchObject({ status: "applied", providerAdjusted: true, applied: 3 });
      if (result.status !== "applied") throw new Error("Expected sending readback");
      expect(result.provisionedRecords[0]).toMatchObject({ ...records[0], ttl: 600 });
    } finally {
      Object.assign(cfSending, previous);
    }
  });

  test("sending readback flags unexpected names, changed existing DNS and unavailable evidence for review", async () => {
    const previous = { ...cfSending };
    const provider = await providers.create(owner, "dom-a", {
      driver: "cloudflare", name: "Sending readback", fields: { accountId: "acct-1", apiToken: cloudflareToken },
    });
    try {
      for (const scenario of ["unexpected", "modified", "unavailable", "patch-failed", "preserved"] as const) {
        const name = `${scenario}.acme.com`;
        cfSending.drop = false;
        const domain = await domainService.create(owner, "dom-a", { name });
        const policy = { id: scenario, type: "TXT", name: `_dmarc.${name}`, content: "v=DMARC1; p=none", ttl: 300 };
        cloudflareRecords.push(policy);
        const service = new DomainSetupService(connection.db, authz, providers, domainService, {
          confirmationSecret: "readback-test", encryptionKey, dns,
          async fetch(input, init) {
            const path = new URL(input).pathname;
            if (scenario === "patch-failed" && init?.method === "PATCH") return json({ success: false }, 403);
            if (path.endsWith("/test-sending-id/dns")) {
              if (scenario === "unavailable") return json({ success: false }, 503);
              if (scenario === "modified") policy.ttl = 600;
              return json({ success: true, result: [
                { type: "MX", name: scenario === "unexpected" ? name : `cf-bounce.${name}`, content: "route1.mx.cloudflare.net", priority: 30 },
                { type: "TXT", name: `cf-bounce._domainkey.${name}`, content: "p=actual" },
                { type: "TXT", name: policy.name, content: policy.content },
              ] });
            }
            return fakeFetch(input, init);
          },
        });
        await service.link(owner, "dom-a", domain.id, { providerId: provider.id });
        const result = await service.autoConfigure(owner, "dom-a", domain.id, {});
        expect(result.status).toBe(scenario === "preserved" ? "applied" : "needsReview");
        if (result.status !== "applied" && result.status !== "needsReview") throw new Error("Expected readback");
        expect(result.provisionedRecords.map((record) => record.name)).not.toContain(policy.name);
        expect(result.applied).toBe(scenario === "unavailable" ? 0 : 2);
        if (scenario === "patch-failed") {
          expect(result.view.native).toContainEqual(expect.objectContaining({ key: "dropSuppressedRecipients", state: "action" }));
        }
      }
    } finally {
      Object.assign(cfSending, previous);
    }
  });

  test("rechecks after DNS is live while SES MAIL FROM is pending and notifies admins once", async () => {
    const domain = await domainService.create(otherOwner, "dom-b", { name: "recheck.ses.example" });
    const provider = await providers.create(otherOwner, "dom-b", {
      driver: "ses", name: "SES recheck send and receive",
      fields: {
        region: "us-east-1", accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        inboundTopicArn: "arn:aws:sns:us-east-1:123456789012:inbound",
      },
    });
    sesIdentity.verified = true;
    const plan = await setup.link(otherOwner, "dom-b", domain.id, { providerId: provider.id });
    expect(sesIdentity.mailFromDomains.get(domain.name)).toBe(`bounce.${domain.name}`);
    expect(plan.records.filter((record) => record.purpose === "signing")).toMatchObject([{ group: "receiving" }]);
    expect(plan.records.filter((record) => record.purpose === "returnPath")).toMatchObject([
      { type: "MX", name: `bounce.${domain.name}`, value: "feedback-smtp.us-east-1.amazonses.com", priority: 10, group: "sending", optional: false },
      { type: "TXT", name: `bounce.${domain.name}`, value: "v=spf1 include:amazonses.com ~all", group: "sending", optional: false },
    ]);
    for (const record of plan.records) {
      if (record.type === "MX") mx.set(record.name, [{ exchange: record.value, priority: record.priority! }]);
      else if (record.type === "CNAME") cname.set(record.name, [record.value]);
      else txt.set(record.name, [[record.value]]);
    }
    expect(await setup.check(otherOwner, "dom-b", domain.id)).toMatchObject({ domain: { status: "verified" }, ready: false });
    expect((await setup.recheckPending()).becameReady).not.toContain(domain.id);
    await confirmInbound(otherOwner, "dom-b", domain.id, provider.id);
    sesIdentity.mailFromVerified = true;
    expect((await setup.recheckPending()).becameReady).toContain(domain.id);
    expect((await setup.recheckPending()).becameReady).not.toContain(domain.id);
    const rows = await connection.db.select({ userId: notifications.userId, data: notifications.data }).from(notifications)
      .where(eq(notifications.kind, "domain.ready"));
    expect(rows.filter((row) => row.data.domainName === domain.name).map(({ userId }) => userId).sort()).toEqual(["d-admin", "d-other"]);
    const notificationService = new NotificationService(connection.db, authz);
    const { items } = await notificationService.list(otherOwner, {});
    expect(items).toContainEqual(expect.objectContaining({ kind: "domain.ready", data: { domainName: domain.name } }));
  });
});
