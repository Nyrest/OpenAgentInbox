import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import {
  AttachmentService, AuthzService, AutomationService, DomainService, DomainSetupService, DraftService, EventService, InboxService,
  LabelService, MessageService, MetricsService, ProviderService, SearchService, WEBHOOK_DELIVERY_JOB,
  WebhookDeliveryService, type McpEventOptions,
} from "@openagentinbox/core";
import {
  apikey, backgroundJobs, claimBackgroundJob, completeBackgroundJob, createDbClient, domains, failBackgroundJob,
  inboxes, labels, mcpEventStreams, mcpEventSubscriptions, member, messageLabels, oauthAccessToken, oauthClient,
  organization, outboxEvents, providerConnections, repeatBackgroundJob, runMigrations, user,
} from "@openagentinbox/db";
import { MemoryStreamingStorage } from "@openagentinbox/storage";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { createMcpHandler } from "../src/mcp";

const { db, close } = createDbClient({ pglite: new PGlite() });
const organizationId = "org";
const inboxId = "allowed";
const domainKey = "domain-key";
const name = "message.received";
const secret = "whsec_" + randomBytes(32).toString("base64");
const url = "https://hooks.example.com/target";
const subscribe = { name, arguments: { inboxId }, delivery: { mode: "webhook", secret, url }, cursor: null };
const unsubscribe = { name, arguments: { inboxId }, delivery: { mode: "webhook", url } };
const received: { headers: Headers; body: string }[] = [];
let status = 200;
let receiver: Bun.Server<undefined>;
let http: Bun.Server<undefined>;
let endpoint: URL;
let worker: WebhookDeliveryService;
let mail: MessageService;
let events: EventService;
let blocked = false;
let onResolve: (() => Promise<void>) | undefined;
const tokenHash = (value: string) => createHash("sha256").update(value).digest("base64url");

beforeAll(async () => {
  await runMigrations(db);
  await db.insert(organization).values({ id: organizationId, name: "Events", slug: "events" });
  await db.insert(providerConnections).values({
    id: "ingress", organizationId, name: "Ingress", driver: "cloudflare",
    capabilities: { receive: true }, encryptedConfig: { encrypted: "fixture" },
  });
  await db.insert(domains).values({
    id: "domain", organizationId, name: "example.net", status: "verified", receiveProviderId: "ingress",
  });
  await db.insert(inboxes).values([inboxId, "hidden"].map((id) => ({
    organizationId, id, domainId: "domain", email: id + "@example.net",
  })));
  await db.insert(domains).values({
    id: "other-domain", organizationId, name: "other.net", status: "verified", receiveProviderId: "ingress",
  });
  await db.insert(inboxes).values({ organizationId, id: "outside", domainId: "other-domain", email: "outside@other.net" });
  await db.insert(labels).values({ id: "work", inboxId, name: "Work" });
  await db.insert(apikey).values(["key", "second", domainKey].map((id) => ({
    id, name: "Key " + id, key: tokenHash(id), referenceId: organizationId, configId: "organization",
    metadata: JSON.stringify({ inboxIds: [inboxId] }), permissions: JSON.stringify({ openagentinbox: ["events:read"] }),
  })));
  await db.insert(user).values({ id: "u", email: "u@example.net", name: "U" });
  await db.insert(member).values({ id: "m", organizationId, role: "owner", userId: "u" });
  await db.insert(oauthClient).values({ id: "c", name: "Test client", clientId: "client", redirectUris: [] });
  await db.insert(oauthAccessToken).values(["one", "two"].map((id) => ({
    id, userId: "u", clientId: "client", token: tokenHash(id), scopes: ["events:read"], expiresAt: new Date(Date.now() + 3600_000),
  })));

  receiver = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.text();
    received.push({ body, headers: request.headers });
    const payload = JSON.parse(body);
    if (payload.type === "verification") {
      return Response.json({ challenge: new URL(request.url).pathname === "/bad" ? "wrong" : payload.challenge });
    }
    return new Response(null, { status });
  } });
  // The production guard validates the public URL before this test-only
  // transport sends the exact request to our loopback receiver.
  const options: McpEventOptions = {
    encryptionKey: "ae".repeat(32),
    resolveHostname: async () => {
      await onResolve?.();
      return [{ address: blocked ? "127.0.0.1" : "8.8.8.8", family: 4 }];
    },
    request: async (target, init) => fetch(new URL(new URL(target).pathname, receiver.url), {
      method: init.method, body: init.body, headers: init.headers, redirect: "error", signal: init.signal,
    }),
  };
  worker = new WebhookDeliveryService(db, options);
  const authz = new AuthzService(db, {
    verifySession: async () => null,
    async verifyApiKey(id) {
      if (id === domainKey) return { organizationId, domainIds: ["domain"], credentialId: id, scopes: ["events:read"] };
      return { organizationId, inboxIds: [inboxId], credentialId: id, scopes: id === "denied" ? [] : ["events:read"] };
    },
    async verifyOAuthToken() { return { userId: "u", scopes: ["events:read"], audiences: [endpoint.href] }; },
  });
  const storage = new MemoryStreamingStorage();
  const domainService = new DomainService(db, authz);
  const providers = new ProviderService(db, authz);
  mail = new MessageService(db, authz, storage);
  events = new EventService(db, authz, options);
  http = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: createMcpHandler({
    db, authz, providers, domains: domainService, messages: mail, events,
    domainSetup: new DomainSetupService(db, authz, providers, domainService, { confirmationSecret: "test" }),
    automations: new AutomationService(db, authz),
    inboxes: new InboxService(db, authz), labels: new LabelService(db, authz), drafts: new DraftService(db, authz, mail),
    attachments: new AttachmentService(db, authz, storage), metrics: new MetricsService(db, authz),
    search: new SearchService(db, authz),
  }) });
  endpoint = new URL("/mcp", http.url);
});

afterAll(async () => {
  await http?.stop(true);
  await receiver?.stop(true);
  await close();
});

beforeEach(async () => {
  received.length = 0;
  status = 200;
  blocked = false;
  onResolve = undefined;
  await db.delete(mcpEventSubscriptions);
  await db.delete(backgroundJobs).where(eq(backgroundJobs.jobType, WEBHOOK_DELIVERY_JOB));
  await db.update(apikey).set({ enabled: true });
  await db.update(apikey).set({ metadata: JSON.stringify({ domainIds: ["domain"] }) }).where(eq(apikey.id, domainKey));
});

function post(method: string, params: object, key = "key", id: string | number = 1, headers: Record<string, string> = {}) {
  return fetch(endpoint, {
    method: "POST", body: JSON.stringify({ jsonrpc: "2.0", method, params,
      id: method === "notifications/cancelled" ? undefined : id }),
    headers: { accept: "application/json, text/event-stream", "content-type": "application/json",
      ...(key.startsWith("Bearer ") ? { authorization: key } : { "x-api-key": key }), ...headers },
  });
}

async function rpc(method: string, params: object, key?: string) {
  return (await post(method, params, key)).json();
}

function ingest(id: string, inbox = inboxId) {
  return mail.ingest({ organizationId, inboxId: inbox, providerConnectionId: "ingress", providerMessageKey: id,
    raw: new TextEncoder().encode(`From: sender@example.com\r\nTo: ${inbox}@example.net\r\nSubject: PRIVATE SUBJECT\r\nMessage-ID: <${id}@example.net>\r\n\r\nPRIVATE BODY\r\n`),
  });
}

async function runDelivery() {
  const job = await claimBackgroundJob(db, { jobTypes: [WEBHOOK_DELIVERY_JOB], workerId: "worker", leaseMs: 30_000 });
  if (!job?.lockToken) throw new Error("No webhook job available");
  const result = await worker.deliver(job);
  if (result.retryAt) await failBackgroundJob(db, job.id, job.lockToken, { safeError: "test", retryAt: new Date(0) });
  else if (result.repeatAt) await repeatBackgroundJob(db, job.id, job.lockToken, result.repeatAt);
  else await completeBackgroundJob(db, job.id, job.lockToken);
  return result;
}

function signed(index: number, id: string, key = secret) {
  const { headers, body } = received[index]!;
  const stamp = headers.get("webhook-timestamp");
  const webhookId = headers.get("webhook-id");
  expect(headers.get("x-mcp-subscription-id")).toBe(id);
  expect(headers.get("content-type")).toBe("application/json");
  expect(Math.abs(Number(stamp) - Date.now() / 1000)).toBeLessThan(30);
  const mac = createHmac("sha256", Buffer.from(key.slice(6), "base64")).update(webhookId + "." + stamp + "." + body).digest("base64");
  expect(headers.get("webhook-signature")?.split(" ")).toContain("v1," + mac);
  const payload = JSON.parse(body);
  if (!payload.type) expect(webhookId).toBe(payload.eventId);
  return payload;
}

const subscribed = z.object({ result: z.object({ id: z.string(), refreshBefore: z.iso.datetime(), cursor: z.string(), truncated: z.boolean() }) });
const polled = z.object({ result: z.object({ events: z.array(z.object({ eventId: z.string() })), cursor: z.string(), hasMore: z.boolean(), truncated: z.boolean() }) });

test("discovery includes both capabilities and permission-gated JSON Schemas", async () => {
  const capabilities = { events: {}, extensions: { "io.modelcontextprotocol/events": {} } };
  expect(await rpc("initialize", { protocolVersion: "2025-11-25", clientInfo: { name: "events-test", version: "1" }, capabilities: {} }))
    .toMatchObject({ result: { capabilities } });
  expect(await rpc("server/discover", {})).toMatchObject({ result: { capabilities, resultType: "complete" } });
  expect(await rpc("events/list", {})).toMatchObject({ result: { events: expect.arrayContaining([
    expect.objectContaining({ name, delivery: ["webhook", "poll", "push"],
      inputSchema: expect.objectContaining({ type: "object", additionalProperties: false }),
      payloadSchema: expect.objectContaining({ type: "object", properties: expect.objectContaining({ inboxId: expect.anything() }) }) }),
    expect.objectContaining({ name: "message.sent" }), expect.objectContaining({ name: "delivery.failed" }),
  ]) } });
  expect(await rpc("events/list", {}, "denied")).toMatchObject({ error: { code: -32024 } });
  expect(await rpc("events/poll", { name, arguments: { inboxId: "hidden" } })).toMatchObject({ error: { code: -32024 } });
  expect(await rpc("events/poll", { name, arguments: { unexpected: true } })).toMatchObject({ error: { code: -32602 } });
});

test("callback failures are categorized, SSRF is blocked, invalid secrets stay private", async () => {
  const bad = { ...subscribe, delivery: { ...subscribe.delivery, url: "https://hooks.example.com/bad" } };
  expect(await rpc("events/subscribe", bad)).toMatchObject({ error: { code: -32015, data: { reason: "challenge_failed" } } });
  const version = "2026-07-28";
  const modern = { ...bad, _meta: { "io.modelcontextprotocol/protocolVersion": version } };
  const headers = { "mcp-method": "events/subscribe", "mcp-protocol-version": version };
  expect((await post("events/subscribe", modern, "key", 1, headers)).status).toBe(400);
  expect(await (await post("events/subscribe", modern, "key", 1, { ...headers, "mcp-name": name })).json())
    .toMatchObject({ error: { code: -32027, data: { reason: "challenge_failed" } } });
  for (const destination of ["https://127.0.0.1/", "http://hooks.example.com/", "https://user@hooks.example.com/"]) {
    expect(await rpc("events/subscribe", { ...subscribe, delivery: { ...subscribe.delivery, url: destination } })).toHaveProperty("error");
  }
  const invalid = await rpc("events/subscribe", { ...subscribe, delivery: { ...subscribe.delivery, secret: "whsec_invalid" } });
  expect(invalid).toMatchObject({ error: { code: -32602 } });
  expect(JSON.stringify(invalid)).not.toContain("whsec_invalid");
  expect(received).toHaveLength(2);
  expect(await db.select().from(mcpEventSubscriptions)).toHaveLength(0);
});

test("verified upsert rotates secrets, isolates owners and unsubscribes idempotently", async () => {
  const result = await rpc("events/subscribe", subscribe);
  const { id } = subscribed.parse(result).result;
  expect(JSON.stringify(result)).not.toContain(secret);
  expect(signed(0, id)).toMatchObject({ type: "verification", challenge: expect.any(String) });
  const replacement = "whsec_" + randomBytes(24).toString("base64");
  const refresh = await rpc("events/subscribe", { ...subscribe, ttlMs: 60_000, delivery: { ...subscribe.delivery, secret: replacement } });
  expect(subscribed.parse(refresh).result.id).toBe(id);
  expect(received).toHaveLength(1);
  const stored = await db.select().from(mcpEventSubscriptions);
  expect(stored).toHaveLength(1);
  expect(stored[0]?.encryptedSigningSecret).not.toContain(replacement);
  expect(stored[0]?.previousSecret).not.toContain(secret);
  await rpc("events/unsubscribe", unsubscribe, "second");
  await ingest("rotate");
  await worker.dispatchPending();
  await runDelivery();
  signed(1, id, replacement);
  signed(1, id, secret);
  for (let i = 0; i < 2; i++) expect(await rpc("events/unsubscribe", unsubscribe)).toMatchObject({ result: {} });
  expect((await db.select().from(mcpEventSubscriptions))[0]?.revokedAt).toBeInstanceOf(Date);
});

test("inbound outbox signs metadata, retries 500 in order, drops 413 and deactivates on 410", async () => {
  const { id, cursor } = subscribed.parse(await rpc("events/subscribe", { ...subscribe, arguments: {} })).result;
  await ingest("private", "hidden");
  const message = await ingest("retry");
  await worker.dispatchPending();
  await worker.dispatchPending();
  status = 500;
  expect((await runDelivery()).retryAt!.getTime()).toBeGreaterThan(Date.now() + 25_000);
  const event = signed(1, id);
  expect(event).toMatchObject({ name, eventId: expect.any(String), timestamp: expect.any(String), cursor: expect.any(String),
    data: { inboxId, organizationId, messageId: message.messageId, threadId: expect.any(String) } });
  expect(JSON.stringify(event)).not.toContain("PRIVATE");
  expect((await db.select().from(mcpEventSubscriptions))[0]?.position).toBe(BigInt(cursor));
  expect((await db.select().from(mcpEventSubscriptions))[0]?.lastResponseStatus).toBe(500);
  await ingest("drop");
  await ingest("gone");
  status = 200;
  await runDelivery();
  expect(signed(2, id)).toEqual(event);
  expect((await db.select().from(mcpEventSubscriptions))[0]?.lastResponseStatus).toBe(200);
  status = 413;
  expect((await runDelivery()).retryAt).toBeUndefined();
  const dropped = signed(3, id);
  expect((await db.select().from(mcpEventSubscriptions))[0]?.lastResponseStatus).toBe(413);
  expect(dropped.eventId).not.toBe(event.eventId);
  status = 410;
  expect((await runDelivery()).retryAt).toBeUndefined();
  expect(signed(4, id).eventId).not.toBe(dropped.eventId);
  expect((await db.select().from(mcpEventSubscriptions))[0]).toMatchObject({
    revokedAt: expect.any(Date), lastDeliveryAt: expect.any(Date), lastResponseStatus: 410,
  });
});

test("a retry retains the original event ID across label edits", async () => {
  const sub = subscribed.parse(await rpc("events/subscribe", { ...subscribe, arguments: { labelIds: ["work"] } })).result;
  const message = await ingest("label-retry");
  await db.insert(messageLabels).values({ inboxId, messageId: message.messageId!, labelId: "work" });
  await worker.dispatchPending();
  status = 500;
  expect((await runDelivery()).retryAt).toBeInstanceOf(Date);
  await db.delete(messageLabels).where(eq(messageLabels.messageId, message.messageId!));
  status = 200;
  await runDelivery();
  expect(signed(2, sub.id)).toEqual(signed(1, sub.id));
});

test("poll starts now, filters inboxes and labels, pages, reports retention gaps and replays published events", async () => {
  const first = polled.parse(await rpc("events/poll", { name, cursor: null })).result;
  expect(first.events).toEqual([]);
  await ingest("hidden", "hidden");
  const a = await ingest("first");
  const b = await ingest("second");
  await db.insert(messageLabels).values({ messageId: b.messageId!, inboxId, labelId: "work" });
  await worker.dispatchPending();
  const next = polled.parse(await rpc("events/poll", { name, cursor: first.cursor, maxEvents: 1 })).result;
  expect(next.events).toHaveLength(1);
  expect(next.hasMore).toBeTrue();
  const last = polled.parse(await rpc("events/poll", { name, cursor: next.cursor })).result;
  expect(last.events).toHaveLength(1);
  const filtered = await rpc("events/poll", { name, arguments: { labelIds: ["work"], domainId: "domain" }, cursor: first.cursor });
  expect(polled.parse(filtered).result.events).toEqual(last.events);
  expect(JSON.stringify(filtered)).not.toContain(a.messageId!);
  await db.delete(outboxEvents).where(eq(outboxEvents.id, next.events[0]!.eventId));
  const replay = polled.parse(await rpc("events/poll", { name, cursor: first.cursor })).result;
  expect(replay.truncated).toBeTrue();
  expect(replay.events).toEqual(last.events);
  const sub = subscribed.parse(await rpc("events/subscribe", { ...subscribe, cursor: first.cursor })).result;
  expect(sub.truncated).toBeTrue();
  await worker.dispatchPending();
  await runDelivery();
  expect(signed(1, sub.id).eventId).toBe(last.events[0]?.eventId);
});

for (const reason of ["revoked", "expired", "rebound", "lost inbox"]) {
  test("queued webhook rechecks access before delivery when " + reason, async () => {
    subscribed.parse(await rpc("events/subscribe", subscribe));
    await ingest(reason.replace(" ", "-"));
    await worker.dispatchPending();
    if (reason === "expired") await db.update(mcpEventSubscriptions).set({ expiresAt: new Date(0) });
    if (reason === "revoked") await db.update(apikey).set({ enabled: false });
    if (reason === "rebound") blocked = true;
    if (reason === "lost inbox") await db.update(apikey).set({ metadata: JSON.stringify({ inboxIds: ["hidden"] }) });
    expect((await runDelivery()).retryAt).toBeUndefined();
    expect(received).toHaveLength(1);
    if (reason !== "expired") expect((await db.select().from(mcpEventSubscriptions))[0]?.revokedAt).toBeInstanceOf(Date);
    await db.update(apikey).set({ metadata: JSON.stringify({ inboxIds: [inboxId] }) });
  });
}

test("workspace managers see only safe MCP details and can stop pending deliveries", async () => {
  const actor = { credential: "session" as const, userId: "u", scopes: [] };
  const other = "other-org";
  await db.insert(organization).values({ id: other, name: "Other", slug: other });
  await db.insert(member).values({ id: "admin", userId: "u", organizationId: other, role: "admin" });
  expect(await events.hasActiveMcpSubscription(actor, organizationId)).toBeFalse();
  const callback = { ...subscribe.delivery, url: url + "?token=sensitive" };
  const { id, refreshBefore } = subscribed.parse(await rpc("events/subscribe", { ...subscribe, delivery: callback })).result;
  const oauth = subscribed.parse(await rpc("events/subscribe", { ...subscribe, ttlMs: 60_000 }, "Bearer one")).result;
  expect(await events.hasActiveMcpSubscription(actor, organizationId)).toBeTrue();
  const first = await events.listMcpSubscriptions(actor, { organizationId, limit: 1 });
  expect(first.items).toEqual([{
    id, name, principalName: "Key key", host: "hooks.example.com", status: "active",
    expiresAt: new Date(refreshBefore), lastDeliveryAt: null, lastResponseStatus: null,
  }]);
  const next = await events.listMcpSubscriptions(actor, { organizationId, cursor: first.nextCursor! });
  expect(next.items).toMatchObject([{ id: oauth.id, principalName: "Test client" }]);
  expect(next.nextCursor).toBeNull();
  expect((await events.listMcpSubscriptions(actor, { organizationId: other })).items).toEqual([]);
  expect(await events.hasActiveMcpSubscription(actor, other)).toBeFalse();
  await expect(events.revokeMcpSubscription(actor, { organizationId: other, subscriptionId: id })).rejects.toMatchObject({ status: 404 });
  for (const role of ["viewer", "member"]) {
    await db.update(member).set({ role }).where(eq(member.id, "m"));
    try {
      await expect(events.listMcpSubscriptions(actor, { organizationId })).rejects.toMatchObject({ status: 403 });
      await expect(events.hasActiveMcpSubscription(actor, organizationId)).rejects.toMatchObject({ status: 403 });
      await expect(events.revokeMcpSubscription(actor, { organizationId, subscriptionId: id })).rejects.toMatchObject({ status: 403 });
    } finally {
      await db.update(member).set({ role: "owner" }).where(eq(member.id, "m"));
    }
  }
  await ingest("manager-revoke");
  await worker.dispatchPending();
  await events.revokeMcpSubscription(actor, { organizationId, subscriptionId: id });
  await events.revokeMcpSubscription(actor, { organizationId, subscriptionId: oauth.id });
  await runDelivery();
  await runDelivery();
  expect(received).toHaveLength(2); // Only the two verification challenges.
  expect((await events.listMcpSubscriptions(actor, { organizationId })).items.map(row => row.status)).toEqual(["revoked", "revoked"]);
  expect(await events.hasActiveMcpSubscription(actor, organizationId)).toBeFalse();
});

test("OAuth unsubscribe matches the persisted selector after gaining a workspace", async () => {
  const subscribedId = subscribed.parse(await rpc("events/subscribe", { ...subscribe, arguments: {} }, "Bearer one")).result.id;
  const otherId = subscribed.parse(await rpc("events/subscribe", subscribe, "Bearer one")).result.id;
  const organizationId = "additional";
  await db.insert(organization).values({ id: organizationId, name: "Additional", slug: "additional" });
  await db.insert(member).values({ id: "additional-member", organizationId, role: "owner", userId: "u" });
  await db.insert(domains).values({ id: "additional-domain", organizationId, name: "extra.example", status: "verified" });
  await db.insert(inboxes).values({ id: "extra", organizationId, domainId: "additional-domain", email: "extra@extra.example" });
  const stop = () => rpc("events/unsubscribe", { ...unsubscribe, arguments: {} }, "Bearer two");
  expect(await stop()).toMatchObject({ result: {} });
  expect(await stop()).toMatchObject({ result: {} });
  const rows = await db.select().from(mcpEventSubscriptions);
  expect(rows.find(row => row.id === subscribedId)?.revokedAt).toBeInstanceOf(Date);
  expect(rows.find(row => row.id === otherId)?.revokedAt).toBeNull();
});

test("OAuth refresh binds the new token to the same user and client, revocation stops delivery", async () => {
  const first = subscribed.parse(await rpc("events/subscribe", subscribe, "Bearer one")).result;
  const next = subscribed.parse(await rpc("events/subscribe", subscribe, "Bearer two")).result;
  expect(next.id).toBe(first.id);
  await db.update(oauthAccessToken).set({ revoked: new Date() }).where(eq(oauthAccessToken.id, "one"));
  await ingest("oauth-first");
  await worker.dispatchPending();
  await runDelivery();
  signed(1, first.id);
  await db.update(oauthAccessToken).set({ revoked: new Date() }).where(eq(oauthAccessToken.id, "two"));
  await ingest("oauth-revoked");
  await worker.dispatchPending();
  await runDelivery();
  expect(received).toHaveLength(2);
  expect((await db.select().from(mcpEventSubscriptions))[0]?.revokedAt).toBeInstanceOf(Date);
});

test("refresh uses canonical arguments, enforces granted TTL and retires a lost grant", async () => {
  const scoped = { ...subscribe, arguments: { inboxId, domainId: "domain" }, ttlMs: 30_000 };
  const first = subscribed.parse(await rpc("events/subscribe", scoped)).result;
  expect(Date.parse(first.refreshBefore) - Date.now()).toBeLessThanOrEqual(30_000);
  const refreshed = await rpc("events/subscribe", { ...subscribe, arguments: { domainId: "domain", inboxId } });
  expect(subscribed.parse(refreshed).result.id).toBe(first.id);
  await db.update(apikey).set({ enabled: false });
  expect(await rpc("events/subscribe", scoped)).toMatchObject({ error: { code: -32024 } });
  expect((await db.select().from(mcpEventSubscriptions))[0]?.revokedAt).toBeInstanceOf(Date);
});

test("maxAgeMs excludes out-of-order old events and modern webhook unsubscribe accepts just a URL", async () => {
  const cursor = polled.parse(await rpc("events/poll", { name })).result.cursor;
  await ingest("recent");
  await db.insert(outboxEvents).values({
    organizationId, inboxId, occurredAt: new Date(0), eventType: name, metadata: { messageId: "old" },
  });
  const page = polled.parse(await rpc("events/poll", { name, cursor, maxAgeMs: 60_000 })).result;
  expect(page.truncated).toBeTrue();
  expect(page.events).toHaveLength(1);
  const sub = subscribed.parse(await rpc("events/subscribe", { ...subscribe, cursor, maxAgeMs: 60_000 })).result;
  expect(sub.truncated).toBeTrue();
  await worker.dispatchPending();
  expect((await runDelivery()).repeatAt).toBeUndefined();
  expect(signed(1, sub.id).eventId).toBe(page.events[0]?.eventId);
  expect(await rpc("events/unsubscribe", { ...unsubscribe, delivery: { url } })).toMatchObject({ result: {} });
});

test("concurrent streams are bounded per principal and disconnect releases the slot", async () => {
  const responses: Response[] = [];
  try {
    for (let i = 0; i < 4; i++) responses.push(await post("events/stream", { name }, "key", i));
    expect(await (await post("events/stream", { name }, "key", 5)).json())
      .toMatchObject({ error: { code: -32025, data: { limit: "streams", max: 4 } } });
  } finally {
    await Promise.all(responses.map((response) => response.body!.cancel()));
  }
  for (let i = 0; i < 20 && (await db.select().from(mcpEventStreams)).length; i++) await Bun.sleep(50);
  expect(await db.select().from(mcpEventStreams)).toHaveLength(0);
});

function eventFrames(res: Response) {
  expect(res.headers.get("content-type")).toBe("text/event-stream");
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  async function frame() {
    while (!buffer.includes("\n\n")) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("Missing SSE frame");
      buffer += decoder.decode(chunk.value, { stream: true });
    }
    const end = buffer.indexOf("\n\n");
    const data = buffer.slice(0, end).split("data: ")[1]!;
    buffer = buffer.slice(end + 2);
    return JSON.parse(data);
  }
  return { reader, frame };
}

test("domain-restricted poll, SSE replay and webhook skip other-domain events", async () => {
  for (const args of [{ inboxId: "outside" }, { domainId: "other-domain" }]) {
    expect(await rpc("events/poll", { name, arguments: args }, domainKey)).toMatchObject({ error: { code: -32024 } });
    expect(await rpc("events/subscribe", { ...subscribe, arguments: args }, domainKey)).toMatchObject({ error: { code: -32024 } });
  }
  const { id, cursor } = subscribed.parse(await rpc("events/subscribe", { ...subscribe, arguments: {} }, domainKey)).result;
  await db.insert(outboxEvents).values({ organizationId, inboxId: "outside", eventType: name, metadata: { messageId: "private" } });
  const allowed = await ingest("domain-allowed");
  const page = await rpc("events/poll", { name, cursor }, domainKey);
  expect(polled.parse(page).result.events).toHaveLength(1);
  const expected = { name, data: { inboxId, messageId: allowed.messageId } };
  expect(page).toMatchObject({ result: { events: [expected] } });
  const { frame, reader } = eventFrames(await post("events/stream", { name, cursor, heartbeatMs: 1000 }, domainKey));
  try {
    expect(await frame()).toMatchObject({ method: "notifications/events/active" });
    expect(await frame()).toMatchObject({ method: "notifications/events/event", params: expected });
    expect(await frame()).toMatchObject({ method: "notifications/events/heartbeat" });
  } finally {
    await reader.cancel();
  }
  await worker.dispatchPending();
  expect((await runDelivery()).repeatAt).toBeUndefined();
  expect(signed(1, id)).toMatchObject(expected);
  expect(received).toHaveLength(2);
}, 10_000);

test("webhook intersects current inbox and domain grants again after hostname resolution", async () => {
  subscribed.parse(await rpc("events/subscribe", { ...subscribe, arguments: {} }, domainKey));
  await ingest("dns-scope");
  await worker.dispatchPending();
  onResolve = async () => {
    await db.update(apikey).set({
      metadata: JSON.stringify({ domainIds: ["other-domain"], inboxIds: [inboxId, "outside"] }),
    }).where(eq(apikey.id, domainKey));
  };
  expect((await runDelivery()).retryAt).toBeUndefined();
  expect(received).toHaveLength(1);
  expect((await db.select().from(mcpEventSubscriptions))[0]?.revokedAt).toBeInstanceOf(Date);
});

test("push streams active, new mail and cursor heartbeat until authenticated cancellation", async () => {
  const { reader, frame } = eventFrames(await post("events/stream", { name, cursor: null, heartbeatMs: 1000 }, "key", "stream-1"));
  try {
    const _meta = { "io.modelcontextprotocol/subscriptionId": "stream-1" };
    expect(await frame()).toMatchObject({ method: "notifications/events/active", params: { _meta, truncated: false, heartbeatMs: 1000 } });
    expect((await post("notifications/cancelled", { requestId: "stream-1" }, "second")).status).toBe(202);
    await ingest("stream-hidden", "hidden");
    const msg = await ingest("stream-visible");
    const event = await frame();
    expect(event).toMatchObject({ method: "notifications/events/event", params: { _meta, name, data: { messageId: msg.messageId } } });
    expect(await frame()).toMatchObject({ method: "notifications/events/heartbeat", params: { _meta, cursor: event.params.cursor } });
    expect((await post("notifications/cancelled", { requestId: "stream-1" })).status).toBe(202);
    expect(await frame()).toMatchObject({ id: "stream-1", result: { resultType: "complete" } });
    expect((await reader.read()).done).toBeTrue();
    expect(await db.select().from(mcpEventStreams)).toHaveLength(0);
  } finally {
    await reader.cancel();
  }
}, 10_000);
