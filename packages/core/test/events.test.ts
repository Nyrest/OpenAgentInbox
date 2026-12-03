import { afterAll, beforeAll, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import {
  claimBackgroundJob, completeBackgroundJob, createDbClient, eventSubscriptions, failBackgroundJob, inboxes, member,
  messages, organization, outboxEvents, providerConnections, runMigrations, user, webhookDeliveries,
} from "@openagentinbox/db";
import { ForbiddenError, SsrfBlockedError, type ActorContext } from "@openagentinbox/shared";
import { MemoryStreamingStorage } from "@openagentinbox/storage";
import { eq } from "drizzle-orm";
import { Webhook } from "standardwebhooks";
import { AuthzService, EventService, MessageService, WEBHOOK_DELIVERY_JOB, WebhookDeliveryService } from "../src";

const { db, close } = createDbClient({ pglite: new PGlite() });
const actor: ActorContext = { credential: "session", userId: "alice", scopes: [] };
const other: ActorContext = { credential: "session", userId: "bob", scopes: [] };
const authz = new AuthzService(db, {
  verifySession: async () => null, verifyApiKey: async () => null, verifyOAuthToken: async () => null,
});
const encryptionKey = "ae".repeat(32);
const expiresAt = () => new Date(Date.now() + 3600_000).toISOString();
const publicDns = async () => [{ address: "8.8.8.8", family: 4 }];
const events = new EventService(db, authz, { resolveHostname: publicDns, encryptionKey });
const inboxScope = { organizationId: "a", inboxId: "inbox-a" };
const claim = () => claimBackgroundJob(db, { workerId: "test", jobTypes: [WEBHOOK_DELIVERY_JOB], leaseMs: 60_000 });

beforeAll(async () => {
  await runMigrations(db);
  await db.insert(user).values([
    { id: "alice", email: "alice@example.com", name: "Alice" },
    { id: "bob", email: "bob@example.com", name: "Bob" },
  ]);
  await db.insert(organization).values([
    { id: "a", name: "A", slug: "tenant-a" }, { id: "b", name: "B", slug: "tenant-b" },
  ]);
  await db.insert(member).values([
    { id: "m-a", userId: "alice", organizationId: "a", role: "owner" },
    { id: "m-b", userId: "bob", organizationId: "b", role: "owner" },
  ]);
  await db.insert(providerConnections).values({
    id: "ingress", direction: "inbound", organizationId: "a", name: "Worker", driver: "cloudflare",
    encryptedConfig: { encrypted: "fixture" },
  });
  await db.insert(inboxes).values([
    { id: "inbox-a", organizationId: "a", email: "alice@example.com", inboundProviderId: "ingress" },
    { id: "inbox-b", organizationId: "b", email: "bob@example.com" },
  ]);
});
afterAll(close);

test("event listing follows the transaction and supports tenant-scoped cursor pagination", async () => {
  const mail = new MessageService(db, authz, new MemoryStreamingStorage());
  const raw = new TextEncoder().encode("From: sender@example.com\r\nTo: alice@example.com\r\nSubject: Receipt\r\nMessage-ID: <evt@example.com>\r\n\r\nPRIVATE BODY\r\n");
  const delivery = await mail.ingest({ inboxId: "inbox-a", providerConnectionId: "ingress", providerMessageKey: "evt-test", raw });
  expect(await db.select().from(messages).where(eq(messages.id, delivery.messageId!))).toHaveLength(1);
  const page = await events.listEvents(actor, { ...inboxScope, eventTypes: ["message.received"], limit: 1 });
  expect(page.items[0]).toMatchObject({ eventType: "message.received", metadata: { messageId: delivery.messageId } });
  const eventAt = new Date("2026-01-15T12:00:00.133Z");
  await db.insert(outboxEvents).values([
    { id: "same-ms-c", ...inboxScope, occurredAt: eventAt, eventType: "message.queued", metadata: {} },
    { id: "same-ms-b", ...inboxScope, occurredAt: eventAt, eventType: "message.queued", metadata: {} },
  ]);
  const first = await events.listEvents(actor, { ...inboxScope, eventTypes: ["message.queued"], limit: 1 });
  expect(first.items.map(({ id }) => id)).toEqual(["same-ms-c"]);
  const next = await events.listEvents(actor, { ...inboxScope, eventTypes: ["message.queued"], limit: 1, cursor: first.nextCursor! });
  expect(next.items.map(({ id }) => id)).toEqual(["same-ms-b"]);
  await expect(events.listEvents(other, inboxScope)).rejects.toBeInstanceOf(ForbiddenError);
});

test("signs allowlisted metadata, records backoff, and revokes subscriptions", async () => {
  const subscription = await events.createSubscription(actor, {
    ...inboxScope, eventTypes: ["message.sent"], targetUrl: "https://hooks.example.com/events", expiresAt: expiresAt(),
  });
  expect(subscription.signingSecret.startsWith("whsec_")).toBe(true);
  const [stored] = await db.select().from(eventSubscriptions).where(eq(eventSubscriptions.id, subscription.id));
  expect(stored?.encryptedSigningSecret).not.toContain(subscription.signingSecret);
  expect(JSON.stringify(await events.listSubscriptions(actor, inboxScope))).not.toContain(subscription.signingSecret);
  await expect(events.revokeSubscription(other, { organizationId: "a", subscriptionId: subscription.id })).rejects.toBeInstanceOf(ForbiddenError);

  const [anyMessage] = await db.select().from(messages).where(eq(messages.inboxId, "inbox-a")).limit(1);
  await db.insert(outboxEvents).values({
    id: "sign-and-retry", ...inboxScope, eventType: "message.sent",
    metadata: { messageId: anyMessage!.id, body: "PRIVATE BODY", attachments: [{ contents: "PRIVATE BYTES" }] },
  });
  let hits = 0;
  const receiver = new WebhookDeliveryService(db, {
    encryptionKey, resolveHostname: publicDns, request: async (_url, options) => {
      const signed = options.body!;
      const payload = new Webhook(subscription.signingSecret).verify(signed, options.headers!);
      expect(payload).toMatchObject({ id: "sign-and-retry", type: "message.sent", data: { messageId: anyMessage!.id, to: ["alice@example.com"] } });
      expect(signed).not.toContain("PRIVATE BODY");
      expect(signed).not.toContain("PRIVATE BYTES");
      expect(signed).not.toContain("attachments");
      return new Response(null, { status: ++hits === 1 ? 500 : 204 });
    },
  });
  await receiver.dispatchPending();
  await receiver.dispatchPending();
  const first = await claim();
  if (!first?.lockToken) throw new Error("Webhook job was not claimed");
  const { retryAt } = await receiver.deliver(first);
  expect(retryAt!.getTime() - Date.now()).toBeGreaterThan(25_000);
  const [pending] = await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.eventId, "sign-and-retry"));
  expect(pending).toMatchObject({ status: "pending", responseStatus: 500, attemptCount: 1 });
  await failBackgroundJob(db, first.id, first.lockToken, { retryAt: new Date(0), safeError: "test retry" });
  const second = await claim();
  if (!second?.lockToken) throw new Error("Webhook retry was not claimed");
  await receiver.deliver(second);
  await completeBackgroundJob(db, second.id, second.lockToken);
  expect((await events.listWebhookDeliveries(actor, { organizationId: "a", subscriptionId: subscription.id })).items)
    .toMatchObject([{ status: "delivered", responseStatus: 204, attemptCount: 2 }]);
  await events.renewSubscription(actor, { organizationId: "a", subscriptionId: subscription.id, expiresAt: expiresAt() });
  expect((await events.revokeSubscription(actor, { organizationId: "a", subscriptionId: subscription.id })).revokedAt).toBeInstanceOf(Date);
});

test("rejects private destinations and rechecks DNS at delivery before any HTTP request", async () => {
  for (const address of ["127.0.0.1", "169.254.169.254", "10.12.4.6"]) {
    await expect(events.createSubscription(actor, {
      ...inboxScope, eventTypes: ["message.delivered"], targetUrl: `https://${address}/events`, expiresAt: expiresAt(),
    })).rejects.toBeInstanceOf(SsrfBlockedError);
  }
  await events.createSubscription(actor, {
    ...inboxScope, eventTypes: ["message.delivered"], targetUrl: "https://rebind.example.com/events", expiresAt: expiresAt(),
  });
  const service = new WebhookDeliveryService(db, {
    encryptionKey, resolveHostname: async () => [{ address: "127.0.0.1", family: 4 }],
    request: async () => { throw new Error("Blocked DNS reached the transport"); },
  });
  await db.insert(outboxEvents).values({ id: "rebind", ...inboxScope, eventType: "message.delivered", metadata: {} });
  await service.dispatchPending();
  const job = await claim();
  if (!job?.lockToken) throw new Error("Webhook job was not claimed");
  expect((await service.deliver(job)).retryAt).toBeUndefined();
  const [delivery] = await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.eventId, "rebind"));
  expect(delivery).toMatchObject({ status: "failed", attemptCount: 0, lastError: "Webhook destination blocked" });
  await completeBackgroundJob(db, job.id, job.lockToken);
});
