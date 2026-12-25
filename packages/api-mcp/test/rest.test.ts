import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import {
  AttachmentService, AuthzService, AutomationService, DomainService, DomainSetupService, DraftService, EventService, InboxService, LabelService,
  MessageService, MetricsService, ProviderService, SearchService,
} from "@openagentinbox/core";
import {
  apiIdempotency, backgroundJobs, createDbClient, domains, eventSubscriptions, inboxes, member, messages as messageTable,
  organization, outboundAttempts, rateLimitWindows, runMigrations, scheduledMessages, threads, user,
} from "@openagentinbox/db";
import { errorEnvelopeSchema, MAIL_AGENT_SCOPES, type Scope } from "@openagentinbox/shared";
import { MemoryStreamingStorage } from "@openagentinbox/storage";
import { eq } from "drizzle-orm";
import { createRestHandler, getOpenApiDocument, MachineRateLimiter, renderApiReference, type TransportServices } from "../src";

const origin = "https://app.example.com";
const resourceUrl = origin + "/api/v1";
const client = createDbClient({ pglite: new PGlite() });
const { db } = client;
const storage = new MemoryStreamingStorage();
const scopes: Scope[] = [
  "inboxes:read", "inboxes:manage", "messages:read", "messages:send", "drafts:manage", "attachments:read",
  "automations:read", "automations:manage", "labels:manage", "events:read", "events:manage", "metrics:read", "domains:manage", "providers:manage",
];
let cookieChecks = 0;
const authz = new AuthzService(db, {
  async verifySession() { cookieChecks++; return { userId: "user-a" }; },
  async verifyApiKey(key) {
    if (key === "valid") return { organizationId: "org-a", credentialId: "key-a", scopes };
    if (key === "downgraded") return { organizationId: "org-a", credentialId: "key-a", scopes: ["inboxes:read"] };
    if (key === "mail-agent") return {
      organizationId: "org-a", credentialId: "agent-key", domainIds: ["domain-a"], scopes: [...MAIL_AGENT_SCOPES],
    };
    if (key === "limited") return {
      organizationId: "org-a", credentialId: "key-limited", inboxIds: ["box-a"], scopes: ["inboxes:read", "messages:read"],
    };
    return null;
  },
  async verifyOAuthToken(token) {
    if (token !== "oauth-api" && token !== "oauth-mcp") return null;
    return { userId: "user-a", scopes, audiences: [token === "oauth-api" ? resourceUrl : origin + "/mcp"] };
  },
});
const messages = new MessageService(db, authz, storage);
const dns = {
  resolveNs: async () => [], resolveTxt: async () => [], resolveMx: async () => [], resolveCname: async () => [],
};
const domainService = new DomainService(db, authz, { dns });
const providers = new ProviderService(db, authz, { encryptionKey: "ac".repeat(32) });
const services: TransportServices = {
  db, authz, messages,
  attachments: new AttachmentService(db, authz, storage),
  domains: domainService,
  domainSetup: new DomainSetupService(db, authz, providers, domainService, {
    dns, confirmationSecret: "rest-fixture",
    fetch: async () => Response.json({ success: true, result: [] }),
  }),
  drafts: new DraftService(db, authz, messages),
  events: new EventService(db, authz, {
    encryptionKey: "89".repeat(32),
    resolveHostname: async () => [{ address: "93.184.216.34", family: 4 }],
  }),
  automations: new AutomationService(db, authz),
  inboxes: new InboxService(db, authz),
  labels: new LabelService(db, authz),
  metrics: new MetricsService(db, authz),
  providers,
  search: new SearchService(db, authz),
};
const handler = createRestHandler(services, { resourceUrl, resourceMetadataUrl: origin + "/.well-known/oauth-protected-resource/api/v1" });

function request(path: string, init: RequestInit = {}, credential: string | null = "valid") {
  const headers = new Headers(init.headers);
  if (credential) headers.set("x-api-key", credential);
  return handler(new Request(resourceUrl + path, { ...init, headers }));
}

function json(method: string, body: unknown, key?: string): RequestInit {
  const headers = new Headers({ "content-type": "application/json" });
  if (key) headers.set("idempotency-key", key);
  return { method, headers, body: JSON.stringify(body) };
}

beforeAll(async () => {
  await runMigrations(db);
  await db.insert(organization).values([
    { id: "org-a", name: "A", slug: "a" },
    { id: "org-b", name: "B", slug: "b" },
  ]);
  await db.insert(user).values({ id: "user-a", email: "user@example.com", name: "User" });
  await db.insert(member).values({ id: "member-a", organizationId: "org-a", userId: "user-a", role: "owner" });
  const provider = await services.providers.create({ credential: "session", userId: "user-a", scopes: [] }, "org-a", {
    driver: "resend", name: "Resend", fields: { apiKey: "re_transport_fixture" },
  });
  await db.insert(domains).values([
    { id: "domain-a", organizationId: "org-a", name: "example.com", status: "verified", sendProviderId: provider.id },
    { id: "domain-b", organizationId: "org-b", name: "other.example.com", status: "verified" },
  ]);
  await db.insert(inboxes).values([
    { id: "box-a", email: "box-a@example.com", organizationId: "org-a", domainId: "domain-a" },
    { id: "box-hidden", email: "box-hidden@example.com", organizationId: "org-a", domainId: "domain-a" },
    { id: "box-b", email: "box-b@other.example.com", organizationId: "org-b", domainId: "domain-b" },
  ]);
}, 20_000);

afterAll(() => client.close());

test("public REST requires one machine credential and enforces OAuth resource audience and tenant scope", async () => {
  const cookie = await request("/inboxes", { headers: { cookie: "session=valid" } }, null);
  expect(cookie.status).toBe(401);
  expect(cookie.headers.get("www-authenticate")).toContain("resource_metadata");
  expect(cookieChecks).toBe(0);
  expect((await request("/inboxes", { headers: { authorization: "Bearer oauth-api" } })).status).toBe(401);
  expect((await request("/inboxes", { headers: { authorization: "Bearer oauth-mcp" } }, null)).status).toBe(401);
  const oauth = await request("/inboxes", { headers: { authorization: "Bearer oauth-api" } }, null);
  expect(oauth.status).toBe(200);
  expect((await oauth.json() as { id: string }[]).map(({ id }) => id)).toEqual(["box-a", "box-hidden"]);
  expect((await request("/inboxes/box-b")).status).toBe(403);
  const limited = await request("/inboxes", {}, "limited");
  expect(await limited.json()).toEqual([expect.objectContaining({ id: "box-a" })]);
  expect((await request("/inboxes/box-hidden", {}, "limited")).status).toBe(403);
  expect((await request("/inboxes/box-a", json("PATCH", { displayName: "Blocked" }), "limited")).status).toBe(403);
});

test("lists inbox pages without returning other tenants' inboxes or changing the original list response", async () => {
  const first = await request("/inboxes?limit=1");
  expect(first.status).toBe(200);
  expect(await first.json()).toMatchObject({ items: [{ id: "box-a" }], nextCursor: "box-a" });
  const next = await request("/inboxes?cursor=box-a");
  expect(await next.json()).toMatchObject({ items: [{ id: "box-hidden" }], nextCursor: null });
  const legacy = await request("/inboxes?organizationId=org-a");
  expect(await legacy.json()).toMatchObject([{ id: "box-a" }, { id: "box-hidden" }]);
  const restricted = await request("/inboxes?limit=1", {}, "limited");
  expect(await restricted.json()).toMatchObject({ items: [{ id: "box-a" }], nextCursor: null });
  expect((await request("/inboxes?cursor=box-b")).status).toBe(400);
});

test("REST Mail Agent creates inboxes only on allowed domains, including keyed writes", async () => {
  await db.insert(domains).values({
    id: "other-org-a-domain", organizationId: "org-a", name: "elsewhere.example.com", status: "verified",
  });
  const create = (domainId: string) => request("/organizations/org-a/inboxes",
    json("POST", { domainId, localPart: "mail-agent" }, `agent-${domainId}`), "mail-agent");
  const denied = await create("other-org-a-domain");
  expect(denied.status).toBe(403);
  expect(errorEnvelopeSchema.parse(await denied.json()).error.code).toBe("domain_not_allowed");
  const created = await create("domain-a");
  expect(created.status).toBe(201);
  expect(await created.json()).toMatchObject({ domainId: "domain-a", email: "mail-agent@example.com" });
});

test("auth rate limits credentials independently and hash fallback ignores Bearer casing", async () => {
  await db.delete(rateLimitWindows);
  const replica = () => createRestHandler(services, { resourceUrl, rateLimiter: new MachineRateLimiter(db, {
    limit: 1, windowMs: 60_000,
  }) });
  const limited = replica();
  const requestWith = (header: string) => new Request(resourceUrl + "/inboxes", { headers: { authorization: header } });
  const results = await Promise.all([limited(requestWith("Bearer oauth-api")), replica()(requestWith("bearer oauth-api"))]);
  expect(results.map(({ status }) => status).sort()).toEqual([200, 429]);
  const tooMany = results.find(({ status }) => status === 429)!;
  expect(tooMany.status).toBe(429);
  expect(Number(tooMany.headers.get("retry-after"))).toBeGreaterThan(0);
  expect(Number(tooMany.headers.get("retry-after"))).toBeLessThanOrEqual(60);
  expect(await tooMany.json()).toMatchObject({ error: { code: "rate_limited" } });
  const different = await limited(new Request(resourceUrl + "/inboxes", { headers: { "x-api-key": "valid" } }));
  expect(different.status).toBe(200);
  await db.update(rateLimitWindows).set({ windowStart: new Date(0) });
  expect((await limited(requestWith("Bearer oauth-api"))).status).toBe(200);
});

test("durably replays a keyed draft creation across handlers and rejects a conflicting request", async () => {
  const input = { subject: "Draft", textBody: "Content" };
  const first = await request("/inboxes/box-a/drafts", json("POST", input, "draft-once"));
  expect(first.status).toBe(201);
  const draft = await first.json() as { id: string; revision: number };
  const otherProcess = createRestHandler(services, { resourceUrl });
  const replay = await otherProcess(new Request(resourceUrl + "/inboxes/box-a/drafts", {
    ...json("POST", { textBody: input.textBody, subject: input.subject }, "draft-once"),
    headers: { "content-type": "application/json", "idempotency-key": "draft-once", "x-api-key": "valid" },
  }));
  expect(replay.status).toBe(201);
  expect(replay.headers.get("idempotency-replayed")).toBe("true");
  expect(await replay.json()).toEqual(draft);
  const conflict = await request("/inboxes/box-a/drafts", json("POST", { subject: "Different" }, "draft-once"));
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({ error: { code: "conflict" } });
});

async function checkDeleteReplay(path: string, status = 204) {
  const init = { method: "DELETE", headers: { "idempotency-key": "delete-once" } };
  const first = await request(path, init);
  expect(first.status).toBe(status);
  const replay = await request(path, init);
  expect(replay.status).toBe(status);
  expect(replay.headers.get("idempotency-replayed")).toBe("true");
  if (status === 204) expect(await replay.text()).toBe("");
  else expect(await replay.json()).toEqual(await first.json());
}

test("only the original credential and key can replay a completed inbox deletion", async () => {
  await db.insert(inboxes).values({ id: "delete-me", organizationId: "org-a", domainId: "domain-a", email: "delete@example.com" });
  const path = "/inboxes/delete-me";
  const init = { method: "DELETE", headers: { "idempotency-key": "delete-once" } };
  expect((await request(path, init, "limited")).status).toBe(403);
  await checkDeleteReplay(path);
  expect((await request(path, init, "downgraded")).status).toBe(403);
  expect((await request(path, init, "mail-agent")).status).toBe(403);
  expect((await request(path, { method: "DELETE", headers: { "idempotency-key": "new" } })).status).toBe(403);
  expect((await request("/inboxes/box-b", init)).status).toBe(403);
});

test("manages inbox aliases, access rules, automation rules, labels, members and domains through authorized endpoints", async () => {
  const inbox = "/inboxes/box-a";
  const updated = await request(inbox, json("PATCH", { displayName: "Primary inbox" }, "name-once"));
  expect(updated.status).toBe(200);
  expect(await updated.json()).toMatchObject({ displayName: "Primary inbox" });
  const alias = await request(inbox + "/aliases", json("POST", { domainId: "domain-a", localPart: "O'Hare" }));
  expect(alias.status).toBe(201);
  expect(await (await request(inbox + "/aliases")).json()).toEqual([
    expect.objectContaining({ domainId: "domain-a", email: "o'hare@example.com" }),
  ]);
  const access = await request(inbox + "/access-rules", json("POST", {
    action: "block", operation: "receive", pattern: "*@spam.example.com",
  }));
  expect(access.status).toBe(201);
  const rule = await access.json() as { id: string };
  expect(rule).toMatchObject({ pattern: "@spam.example.com" });
  await checkDeleteReplay(inbox + "/access-rules/" + rule.id);
  const automation = await request("/organizations/org-a/automations", json("POST", {
    name: "Auto-archive", inboxIds: ["box-a"], trigger: { match: "all" }, actions: [{ id: "a", type: "archive" }],
  }));
  expect(automation.status).toBe(201);
  const label = await request(inbox + "/labels", json("POST", { name: "Priority", color: "#445566" }));
  expect(label.status).toBe(201);
  await checkDeleteReplay(inbox + "/labels/" + (await label.json() as { id: string }).id);
  const draft = await request(inbox + "/drafts", json("POST", { subject: "Transient" }));
  await checkDeleteReplay(inbox + "/drafts/" + (await draft.json() as { id: string }).id);
  const membership = await request(inbox + "/members/user-a", json("PUT", { permission: "read" }));
  expect(membership.status).toBe(200);
  expect(await (await request(inbox + "/members")).json()).toEqual([expect.objectContaining({
    userId: "user-a", name: "User", permission: "read",
  })]);
  const domain = await request("/organizations/org-a/domains", json("POST", { name: "organization.example.org" }));
  expect(domain.status).toBe(201);
  const detail = await domain.json() as { id: string; dnsRecords: Array<{ type: string }> };
  expect(detail).toMatchObject({ receiveProviderId: null, sendProviderId: null, subaddressing: true });
  const changed = await request(`/organizations/org-a/domains/${detail.id}`, json("PATCH", { subaddressing: false }));
  expect(await changed.json()).toMatchObject({ subaddressing: false, dnsRecords: detail.dnsRecords });
  expect(detail.dnsRecords[0]?.type).toBe("TXT");
  expect((await request(`/organizations/org-b/domains/${detail.id}`)).status).toBe(403);
});

test("publishes provider capabilities and domain roles and rejects provider mutations", async () => {
  const path = "/organizations/org-a/providers";
  const list = await request(path);
  const [linked] = await list.json() as { id: string }[];
  expect(list.status).toBe(200);
  expect(linked).toMatchObject({
    capabilities: { receive: false, send: true, deliveryEvents: false },
    domains: [{ id: "domain-a", name: "example.com", role: "send" }],
  });
  const providerPath = `${path}/${linked!.id}`;
  expect(await (await request(providerPath)).json()).toEqual(linked);
  expect((await request(path, {}, "limited")).status).toBe(403);
  for (const [route, method] of [
    [path, "POST"], [providerPath, "PATCH"], [providerPath, "DELETE"], [`${providerPath}/test`, "POST"],
  ] as const) {
    expect([404, 405]).toContain((await request(route, { method })).status);
  }
  expect(await (await request(path)).json()).toEqual([linked]);
});

test("links one provider for all supported domain roles and rejects invalid local parts", async () => {
  const provider = await providers.create({ credential: "session", userId: "user-a", scopes: [] }, "org-a", {
    driver: "cloudflare", name: "Domain link fixture", fields: {
      accountId: "fixture-account", apiToken: "cloudflare-api-test-token", webhookSecret: "cloudflare-domain-link-fixture-secret",
    },
  });
  await db.insert(domains).values({ id: "domain-link", organizationId: "org-a", name: "api-link.example" });
  const path = "/domains/domain-link/providers";
  expect((await request(path, json("PUT", { providerId: provider.id }), "limited")).status).toBe(403);
  expect((await request("/domains/domain-b/providers", json("PUT", { providerId: provider.id }))).status).toBe(404);
  expect((await request(path, json("PUT", { receiveProviderId: provider.id, sendProviderId: null }))).status).toBe(400);
  expect((await request(path, json("PUT", {}))).status).toBe(400);
  expect((await request(path, json("PUT", { providerId: provider.id, manual: true }))).status).toBe(400);
  const linked = await request(path, json("PUT", { providerId: provider.id }));
  expect(linked.status).toBe(200);
  expect(await linked.json()).toMatchObject({ id: "domain-link", providerId: provider.id, receiveProviderId: provider.id, sendProviderId: provider.id });
  const sender = (await (await request("/organizations/org-a/providers")).json() as { id: string; driver: string }[])
    .find(({ driver }) => driver === "resend")!;
  const split = await request(path, json("PUT", { providerId: provider.id, sendProviderId: sender.id }));
  expect(await split.json()).toMatchObject({ providerId: null, receiveProviderId: provider.id, sendProviderId: sender.id });
  expect((await request(path, json("PUT", { providerId: sender.id, sendProviderId: provider.id }))).status).toBe(400);
  const receiveOnly = await request(path, json("PUT", { providerId: provider.id, sendProviderId: null }));
  expect(await receiveOnly.json()).toMatchObject({ receiveProviderId: provider.id, sendProviderId: null });
  const cleared = await request(path, {
    ...json("PUT", { providerId: null }),
    headers: { "content-type": "application/json", authorization: "Bearer oauth-api" },
  }, null);
  expect(cleared.status).toBe(200);
  expect(await cleared.json()).toMatchObject({ receiveProviderId: null, sendProviderId: null });
  expect(getOpenApiDocument().paths?.["/domains/{domainId}/providers"]?.put).toMatchObject({ operationId: "setDomainProviders" });

  const invalid = { domainId: "domain-a", localPart: "orders!ops" };
  expect((await request("/organizations/org-a/inboxes", json("POST", invalid))).status).toBe(400);
  expect((await request("/inboxes/box-a", json("PATCH", { localPart: invalid.localPart }))).status).toBe(400);
  expect((await request("/inboxes/box-a/aliases", json("POST", invalid))).status).toBe(400);
});

test("REST applies ownership TXT for an unlinked domain with a scoped DNS token and rejects a foreign verified claim", async () => {
  const owner = { credential: "session" as const, userId: "user-a", scopes: [] };
  const apiToken = "cloudflare-pending-dns-test-token";
  const provider = await providers.create(owner, "org-a", {
    driver: "cloudflare", name: "Pending DNS fixture", fields: { accountId: "fixture-account", apiToken },
  });
  const name = "pending-dns.example";
  const pending = await domainService.create(owner, "org-a", { name });
  const record = pending.dnsRecords.find(({ type }) => type === "TXT")!;
  const calls: string[] = [];
  const restDomains = new DomainService(db, authz, { dns, cloudflare: (domain) => setup.cloudflareDns(domain) });
  const setup: DomainSetupService = new DomainSetupService(db, authz, providers, restDomains, {
    dns, confirmationSecret: "rest-pending-dns", encryptionKey: "ac".repeat(32),
    async fetch(input, init) {
      const path = new URL(input).pathname;
      calls.push(path);
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${apiToken}`);
      if (path.endsWith("/zones")) {
        return Response.json({ success: true, result: [{ id: "pending-zone", name, status: "active", account: { id: "fixture-account" } }] });
      }
      if (path.endsWith("/dns_records/batch")) {
        expect(JSON.parse(String(init?.body)).posts).toEqual([
          expect.objectContaining({ type: "TXT", name: record.name, content: record.value }),
        ]);
        return Response.json({ success: true, result: {} });
      }
      expect(path).toBe("/client/v4/zones/pending-zone/dns_records");
      return Response.json({ success: true, result: [] });
    },
  });
  await setup.connectCloudflare(owner, "org-a", pending.id, { apiToken });
  const rest = createRestHandler({ ...services, domains: restDomains, domainSetup: setup }, { resourceUrl });
  function requestJson(path: string, method: string, body: unknown) {
    const options = json(method, body);
    const headers = new Headers(options.headers);
    headers.set("x-api-key", "valid");
    return rest(new Request(resourceUrl + path, { ...options, headers }));
  }
  const path = `/organizations/org-a/domains/${pending.id}/cloudflare`;
  const body = { records: [{ type: "TXT", name: record.name, content: record.value }] };
  const preview = await requestJson(path + "/preview", "POST", body);
  expect(preview.status).toBe(200);
  expect(await preview.json()).toMatchObject({ requiresConfirmation: false, changes: [expect.objectContaining({ action: "create" })] });
  const applied = await requestJson(path + "/apply", "POST", body);
  expect(applied.status).toBe(200);
  expect(await applied.json()).toEqual({ applied: 1 });
  expect(calls.filter((call) => call.endsWith("/dns_records/batch"))).toHaveLength(1);

  await db.insert(domains).values({ organizationId: "org-b", name, status: "verified" });
  calls.length = 0;
  expect((await requestJson(path + "/preview", "POST", body)).status).toBe(409);
  expect((await requestJson(path + "/apply", "POST", body)).status).toBe(409);
  expect((await requestJson(`/domains/${pending.id}/providers`, "PUT", { providerId: provider.id })).status).toBe(409);
  expect(calls).toEqual([]);
  await providers.remove(owner, "org-a", provider.id);
});

test("queues a send exactly once for an idempotency key and validates media types and method", async () => {
  const input = { to: [{ address: "recipient@example.net" }], subject: "API send", textBody: "Contents" };
  const first = await request("/inboxes/box-a/messages", json("POST", input, "send-once"));
  expect(first.status).toBe(202);
  const second = await request("/inboxes/box-a/messages", json("POST", input, "send-once"));
  expect(second.status).toBe(202);
  const receipt = await first.json() as { messageId: string };
  expect(await second.json()).toMatchObject({ messageId: receipt.messageId, duplicate: true });
  const jobs = await db.select().from(backgroundJobs).where(eq(backgroundJobs.jobType, "mail.send"));
  expect(jobs).toHaveLength(1);
  expect((await request("/inboxes/box-a/messages", json("POST", input))).status).toBe(400);
  expect((await request("/inboxes/box-a/messages", { method: "POST", body: "{}" })).status).toBe(415);
  const unsupported = await request("/inboxes/box-a/messages", { method: "DELETE" });
  expect(unsupported.status).toBe(405);
  expect(unsupported.headers.get("allow")).toContain("GET");
  const options = await request("/inboxes/box-a/messages", { method: "OPTIONS" }, null);
  expect(options.status).toBe(405);
  expect(options.headers.get("allow")).toBe(unsupported.headers.get("allow"));
  expect(await options.json()).toMatchObject({ error: { code: "method_not_allowed" } });
});

test("REST message detail signals a retry without a failure code and clears it after acceptance", async () => {
  const path = "/inboxes/box-a/messages";
  const input = { to: [{ address: "recipient@example.net" }], subject: "Retry" };
  const queued = await request(path, json("POST", input, "retry-detail"));
  const { messageId } = await queued.json() as { messageId: string };
  const detail = async () => (await request(`${path}/${messageId}`)).json();
  const initial = await detail();
  expect(initial).not.toHaveProperty("responseCode");
  expect(initial).not.toHaveProperty("deliveryIssue");
  const [domain] = await db.select().from(domains).where(eq(domains.id, "domain-a"));
  const attempt = {
    organizationId: "org-a", inboxId: "box-a", messageId, providerConnectionId: domain!.sendProviderId!, idempotencyKey: "retry-detail",
  };
  await db.insert(outboundAttempts).values({ ...attempt, attemptNumber: 1, status: "deferred", responseCode: "cloudflare:429" });
  const deferred = await detail();
  expect(deferred).toMatchObject({ status: "queued", deliveryIssue: { state: "retrying" } });
  expect(deferred).not.toHaveProperty("responseCode");
  const [retry] = await db.insert(outboundAttempts).values({ ...attempt, attemptNumber: 2, status: "pending" }).returning();
  await db.update(messageTable).set({ status: "sending" }).where(eq(messageTable.id, messageId));
  const pending = await detail();
  expect(pending).toMatchObject({ status: "sending", deliveryIssue: { state: "retrying" } });
  expect(pending).not.toHaveProperty("responseCode");
  await db.update(outboundAttempts).set({ status: "accepted" }).where(eq(outboundAttempts.id, retry!.id));
  await db.update(messageTable).set({ status: "sent" }).where(eq(messageTable.id, messageId));
  const sent = await detail();
  expect(sent).toMatchObject({ id: messageId, status: "sent" });
  expect(sent).not.toHaveProperty("responseCode");
  expect(sent).not.toHaveProperty("deliveryIssue");
});

test("streams keyed attachment uploads and downloads and rejects mismatched content digests", async () => {
  const draft = await (await request("/inboxes/box-a/drafts", json("POST", { subject: "Upload" }))).json() as { id: string };
  const file = Buffer.from("Attachment with unicode ☃");
  const digest = createHash("sha256").update(file).digest("base64");
  const uploadPath = `/inboxes/box-a/drafts/${draft.id}/attachments?filename=report.txt`;
  const upload = (key: string, datum: Buffer) => request(uploadPath, {
    method: "POST", headers: { "content-type": "text/plain", "idempotency-key": key, "content-digest": `sha-256=:${digest}:` },
    body: new Blob([Uint8Array.from(datum)]).stream(),
  });
  const invalid = await upload("wrong", Buffer.from("changed"));
  expect(invalid.status).toBe(400);
  const first = await upload("right", file);
  expect(first.status).toBe(201);
  const uploaded = await first.json() as { attachment: { id: string }; revision: number };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: (incoming) => handler(new Request(incoming, { headers: new Headers(incoming.headers) })),
  });
  try {
    const replayUpload = (datum: Buffer) => fetch(server.url.origin + "/api/v1" + uploadPath, {
      method: "POST", body: Uint8Array.from(datum), signal: AbortSignal.timeout(3000),
      headers: {
        "x-api-key": "valid", "content-type": "text/plain", "idempotency-key": "right", "content-digest": `sha-256=:${digest}:`,
      },
    });
    const replay = await replayUpload(file);
    expect(replay.status).toBe(201);
    expect(replay.headers.get("idempotency-replayed")).toBe("true");
    expect(await replay.json()).toEqual(uploaded);
    const mismatch = await replayUpload(Buffer.from("changed"));
    expect(mismatch.status).toBe(400);
  } finally {
    await server.stop(true);
  }
  const fetched = await request(`/inboxes/box-a/attachments/${uploaded.attachment.id}`);
  expect(fetched.status).toBe(200);
  expect(fetched.headers.get("content-disposition")).toContain('filename="report.txt"');
  expect(Buffer.from(await fetched.arrayBuffer())).toEqual(file);
});

test("returns a subscription secret once and keeps plaintext out of idempotency records", async () => {
  const path = "/organizations/org-a/subscriptions";
  const init = json("POST", {
    inboxId: "box-a", eventTypes: ["message.received"], targetUrl: "https://receiver.example.com/webhook",
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  }, "subscription-once");
  const first = await request(path, init);
  expect(first.status).toBe(201);
  const subscription = await first.json() as { id: string; signingSecret: string };
  expect(subscription.signingSecret).toStartWith("whsec_");
  const repeated = await request(path, init);
  expect(repeated.status).toBe(409);
  expect(await repeated.text()).not.toContain(subscription.signingSecret);
  const [row] = await db.select().from(eventSubscriptions).where(eq(eventSubscriptions.id, subscription.id));
  expect(row?.encryptedSigningSecret).not.toContain(subscription.signingSecret);
  const cache = await db.select().from(apiIdempotency);
  expect(JSON.stringify(cache)).not.toContain(subscription.signingSecret);
  const list = await request(path);
  expect(list.status).toBe(200);
  expect(await list.text()).not.toContain("signingSecret");
  await checkDeleteReplay(path + "/" + subscription.id, 200);
});

test("search filters, message reads, and metrics use the existing tenant-scoped services", async () => {
  await db.insert(threads).values([
    { id: "thread-search-a", inboxId: "box-a", organizationId: "org-a", subject: "Transport search" },
    { id: "thread-search-b", inboxId: "box-b", organizationId: "org-b", subject: "Transport search" },
  ]);
  await db.insert(messageTable).values([
    { id: "search-a", inboxId: "box-a", organizationId: "org-a", threadId: "thread-search-a", subaddress: "order" },
    { id: "search-b", inboxId: "box-b", organizationId: "org-b", threadId: "thread-search-b" },
  ].map((values) => ({
    ...values, fromAddress: "sender@example.net", subject: "Transport search",
    textBody: "This contains the exact search keyword rutabaga.", htmlBody: "<script>ignored()</script>",
    sanitizedHtml: "<p>rutabaga</p>", rawStorageKey: `fixture/${values.id}`, direction: "inbound" as const, status: "received" as const,
  })));
  const search = await request("/search?query=rutabaga&enhanced_search=false&limit=1");
  expect(search.status).toBe(200);
  expect(await search.json()).toMatchObject({ mode: "lexical", nextCursor: null, items: [{ id: "search-a", subaddress: "order" }] });
  const ranked = await request("/threads/search?query=rutabaga&enhanced_search=true&limit=1", {}, "mail-agent");
  expect(ranked.status).toBe(200);
  expect(await ranked.json()).toMatchObject({
    mode: "lexical", degradedReason: "embedding_not_configured", nextCursor: null,
    items: [{ thread: { id: "thread-search-a", subject: "Transport search" }, messageId: "search-a",
      score: expect.any(Number), snippet: expect.stringContaining("rutabaga") }],
  });
  const detail = await request("/inboxes/box-a/messages/search-a");
  expect(detail.status).toBe(200);
  const payload = await detail.text();
  expect(payload).toContain("sanitizedHtml");
  expect(JSON.parse(payload)).toHaveProperty("subaddress", "order");
  expect(JSON.parse(payload)).not.toHaveProperty("responseCode");
  expect(payload).not.toContain("rawStorageKey");
  expect(payload).not.toContain("<script>");
  expect((await request("/organizations/org-a/metrics/overview")).status).toBe(200);
  expect((await request("/organizations/org-a/metrics/timeseries")).status).toBe(200);
  expect((await request("/organizations/org-a/metrics/breakdowns")).status).toBe(200);
  expect((await request("/organizations/org-b/metrics/overview")).status).toBe(403);
});

test("schedules a draft from ISO input and reuses the durable receipt on retry", async () => {
  const create = await request("/inboxes/box-a/drafts", json("POST", {
    subject: "Scheduled", textBody: "Send later", recipients: [{ kind: "to", email: "recipient@example.net" }],
  }));
  expect(create.status).toBe(201);
  const draft = await create.json() as { id: string; revision: number };
  const init = json("POST", { revision: draft.revision, scheduledAt: new Date(Date.now() + 60_000).toISOString() }, "schedule-once");
  const path = `/inboxes/box-a/drafts/${draft.id}/schedule`;
  const first = await request(path, init);
  expect(first.status).toBe(202);
  const receipt = await first.json() as { messageId: string; scheduledId: string };
  expect(receipt.scheduledId).toBeString();
  const duplicate = await request(path, init);
  expect(duplicate.status).toBe(202);
  expect(await duplicate.json()).toMatchObject({ ...receipt, duplicate: true });
  const cancelled = await request(`/inboxes/box-a/schedules/${receipt.scheduledId}`, { method: "DELETE" });
  expect(cancelled.status).toBe(200);
  expect(await cancelled.json()).toMatchObject({ status: "cancelled" });
});

test("REST lists schedules with an unknown submission outcome", async () => {
  await db.insert(scheduledMessages).values({
    id: "uncertain", inboxId: "box-a", idempotencyKey: "uncertain", scheduledAt: new Date(), status: "unknown",
  });
  const schedules = await request("/inboxes/box-a/schedules");
  expect(schedules.status).toBe(200);
  expect(await schedules.json()).toMatchObject({
    items: expect.arrayContaining([expect.objectContaining({ id: "uncertain", status: "unknown" })]),
  });
});

test("generates only the public routes in OpenAPI 3.1 and serves the pinned Scalar reference", async () => {
  const spec = getOpenApiDocument();
  expect(spec.openapi).toBe("3.1.0");
  expect(spec.servers).toEqual([{ url: "/api/v1" }]);
  expect(spec.paths?.["/inboxes/{inboxId}/messages"]?.post?.security).toEqual([{ ApiKey: [] }, { OAuthBearer: [] }]);
  const withDecisionError = Object.values(spec.paths ?? {}).flatMap(path =>
    Object.values(path).filter(operation => operation?.responses?.[422]).map(operation => operation.operationId));
  expect(withDecisionError.sort()).toEqual(["createAutomation", "updateAutomation"]);
  const providersPath = "/organizations/{organizationId}/providers";
  expect(Object.keys(spec.paths?.[providersPath] ?? {})).toEqual(["get"]);
  expect(Object.keys(spec.paths?.[`${providersPath}/{providerId}`] ?? {})).toEqual(["get"]);
  expect(spec.paths?.[`${providersPath}/{providerId}/test`]).toBeUndefined();
  expect(spec.paths?.["/search"]?.get).toBeDefined();
  expect(spec.paths?.["/threads/search"]?.get?.operationId).toBe("searchThreads");
  for (const path of ["/search", "/threads/search", "/inboxes/{inboxId}/messages/{messageId}"]) {
    expect(JSON.stringify(spec.paths?.[path]?.get)).toContain("attachments:read");
  }
  expect(spec.paths?.["/api/auth"]).toBeUndefined();
  expect(spec.paths?.["/mcp"]).toBeUndefined();
  const scalar = renderApiReference();
  expect(scalar.headers.get("content-security-policy")).toContain("connect-src 'self'");
  const html = await scalar.text();
  expect(html).toContain("@scalar/api-reference@1.86.1/esm.js");
  expect(html).toContain("/api/openapi.json");
  expect(html).toContain("telemetry: false");
});

test("automation REST guards keyed writes, validates patterns and supports preview, order, activity and state", async () => {
  await db.insert(threads).values({ id: "thread-preview", inboxId: "box-a", organizationId: "org-a" });
  await db.insert(messageTable).values({
    id: "preview-a", inboxId: "box-a", organizationId: "org-a", threadId: "thread-preview",
    fromAddress: "sender@example.net", subject: "Preview", rawStorageKey: "fixture/preview", direction: "inbound", status: "received",
  });
  const base = "/organizations/org-a/automations";
  const draft = { name: "Automation", inboxIds: ["box-a"], trigger: { match: "all" }, actions: [{ id: "star", type: "star" }] };
  expect((await request("/inboxes/box-a/automation-rules")).status).toBe(404);
  expect((await request(base, {}, "limited")).status).toBe(403);
  expect((await request(base, json("POST", { ...draft, inboxIds: null }), "mail-agent")).status).toBe(403);
  const invalid = await request(base, json("POST", { ...draft, trigger: { match: "conditions", root: {
    type: "group", combinator: "and", children: [{ type: "condition", field: "body", operator: "matchesRegex", value: "(" }],
  } } }));
  expect(invalid.status).toBe(400);
  expect(await invalid.text()).toContain("trigger.root.children.0.value");
  for (const text of ["bad\0text", "bad\ud800text"]) {
    const rejected = await request(base, json("POST", { ...draft, actions: [{ id: "reply", type: "autoReply", text }] }));
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({ error: { code: "validation_error" } });
  }
  const missing = await request(base, json("POST", { ...draft, trigger: { match: "conditions", root: {
    type: "group", combinator: "and", children: [{ type: "condition", field: "email", operator: "ai", value: "Receipt?" }],
  } } }));
  expect(missing.status).toBe(422);
  expect(await missing.json()).toMatchObject({ error: { code: "decision_model_missing" } });
  const create = () => request(base, json("POST", draft, "automation-once"), "mail-agent");
  const created = await create();
  expect(created.status).toBe(201);
  const { id } = await created.json() as { id: string };
  expect((await create()).headers.get("Idempotency-Replayed")).toBe("true");
  const item = base + "/" + id;
  expect(await (await request(item)).json()).toMatchObject(draft);
  expect(await (await request(item, json("PATCH", { enabled: false }))).json()).toMatchObject({ revision: 2 });
  const rows = await (await request(base + "?inboxId=box-a")).json() as { id: string }[];
  expect(rows.some(row => row.id === id)).toBe(true);
  expect((await request(base + "/reorder", json("POST", { ids: rows.map(row => row.id).reverse() }))).status).toBe(204);
  expect(await (await request(item + "/runs")).json()).toEqual({ items: [], nextCursor: null });
  const preview = await request(base + "/preview", json("POST", { automation: draft, limit: 1 }));
  expect(await preview.json()).toMatchObject([{ messageId: "preview-a", matched: true }]);
  const state = "/inboxes/box-a/messages/preview-a/state";
  expect(await (await request(state, json("PATCH", { trashed: true }))).json()).toMatchObject({ starred: false, trashedAt: expect.any(String) });
  expect(await (await request("/messages?folder=trash")).json()).toMatchObject({ items: [{ id: "preview-a" }] });
  expect(await (await request(state, json("PATCH", { spam: true }))).json()).toMatchObject({ spamAt: expect.any(String), trashedAt: null });
  expect(await (await request(state, json("PATCH", { spam: false }))).json()).toMatchObject({ spamAt: null });
  expect((await request(item, { method: "DELETE" })).status).toBe(204);
});
