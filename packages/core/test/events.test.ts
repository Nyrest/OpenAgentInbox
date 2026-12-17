import { afterAll, beforeAll, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import {
  backgroundJobs, claimBackgroundJob, completeBackgroundJob, createDbClient, deliveryEvents, domains, eventSubscriptions, failBackgroundJob, automations,
  inboxes, labels, member, messages, notifications, organization, outboundAttempts, outboxEvents, providerConnections,
  runMigrations, threads, user, webhookDeliveries,
} from "@openagentinbox/db";
import { ForbiddenError, SsrfBlockedError, type ActorContext } from "@openagentinbox/shared";
import { MemoryStreamingStorage } from "@openagentinbox/storage";
import { and, eq, sql } from "drizzle-orm";
import { Webhook } from "standardwebhooks";
import { AuthzService, EventService, MessageService, NotificationService, WEBHOOK_DELIVERY_JOB, WebhookDeliveryService } from "../src";
import { MAIL_AUTOMATION_JOB } from "../src/inbound-mail";
import { recordDeliveryEvents } from "../src/outbound-mail";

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
    id: "ingress", capabilities: { receive: true }, organizationId: "a", name: "Worker", driver: "cloudflare",
    encryptedConfig: { encrypted: "fixture" },
  });
  await db.insert(domains).values([
    { id: "domain-a", organizationId: "a", name: "example.com", status: "verified", receiveProviderId: "ingress" },
    { id: "domain-b", organizationId: "b", name: "example.net", status: "verified" },
  ]);
  await db.insert(inboxes).values([
    { id: "inbox-a", organizationId: "a", email: "alice@example.com", domainId: "domain-a" },
    { id: "inbox-b", organizationId: "b", email: "bob@example.net", domainId: "domain-b" },
  ]);
});
afterAll(close);

test("event listing follows the transaction and supports tenant-scoped cursor pagination", async () => {
  const mail = new MessageService(db, authz, new MemoryStreamingStorage());
  const raw = new TextEncoder().encode("From: sender@example.com\r\nTo: alice@example.com\r\nSubject: Receipt\r\nMessage-ID: <evt@example.com>\r\n\r\nPRIVATE BODY\r\n");
  const delivery = await mail.ingest({ organizationId: "a", inboxId: "inbox-a", providerConnectionId: "ingress", providerMessageKey: "evt-test", raw });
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

test("dispatches label-filtered receipt events before the asynchronous automation job runs", async () => {
  const labelId = "automatic-receipt-label";
  await db.insert(labels).values({ id: labelId, inboxId: inboxScope.inboxId, name: "Automatic receipts" });
  await db.insert(automations).values({
    id: "receipt-rule", organizationId: "a", inboxIds: [inboxScope.inboxId], position: 0, name: "Label receipts",
    trigger: { match: "conditions", root: { type: "group", combinator: "and", children: [
      { type: "condition", field: "from", operator: "domainIs", value: "example.com" },
      { type: "condition", field: "subject", operator: "contains", value: "receipt" },
    ] } }, actions: [{ id: "a", type: "addLabels", labelNames: ["Automatic receipts"] }],
  });
  const subscription = await events.createSubscription(actor, {
    ...inboxScope, eventTypes: ["message.received"], labelIds: [labelId],
    targetUrl: "https://hooks.example.com/receipts", expiresAt: expiresAt(),
  });
  const mail = new MessageService(db, authz, new MemoryStreamingStorage());
  const receive = (providerMessageKey: string, subject: string) => mail.ingest({
    organizationId: "a", inboxId: inboxScope.inboxId, providerConnectionId: "ingress", providerMessageKey,
    raw: new TextEncoder().encode(`From: sender@example.com\r\nTo: alice@example.com\r\nSubject: ${subject}\r\n\r\nBody\r\n`),
  });
  const matching = await receive("tagged-receipt", "Quarterly receipt");
  await receive("untagged-note", "Quarterly note");

  const service = new WebhookDeliveryService(db);
  await service.dispatchPending();
  const deliveries = await db.select({ metadata: outboxEvents.metadata }).from(webhookDeliveries)
    .innerJoin(outboxEvents, eq(outboxEvents.id, webhookDeliveries.eventId))
    .where(eq(webhookDeliveries.subscriptionId, subscription.id));
  expect(deliveries).toMatchObject([{ metadata: { messageId: matching.messageId } }]);

  const claimAutomation = () => claimBackgroundJob(db, { workerId: "test", jobTypes: [MAIL_AUTOMATION_JOB], leaseMs: 60_000 });
  for (let job = await claimAutomation(); job?.lockToken; job = await claimAutomation()) {
    await mail.processAutomation(job);
    await completeBackgroundJob(db, job.id, job.lockToken);
  }
  const applied = await db.select({ metadata: outboxEvents.metadata }).from(outboxEvents)
    .where(eq(outboxEvents.eventType, "automation.applied"));
  expect(applied).toMatchObject([{ metadata: { messageId: matching.messageId, automationId: "receipt-rule", revision: 1 } }]);

  const legacy = await receive("legacy-tagged-message", "Legacy report");
  await db.insert(backgroundJobs).values({ organizationId: "a", jobType: MAIL_AUTOMATION_JOB,
    idempotencyKey: legacy.messageId!, payload: { messageId: legacy.messageId } });
  await db.insert(automations).values({
    id: "legacy-report-rule", organizationId: "a", inboxIds: [inboxScope.inboxId], position: 1, name: "Label legacy reports",
    migrated: true, trigger: { match: "all" }, actions: [{ id: "a", type: "addLabels", labelNames: ["Automatic receipts"] }],
  });

  const readLegacyEvent = async () => {
    const [event] = await db.select().from(outboxEvents).where(and(eq(outboxEvents.eventType, "message.received"),
      eq(sql`${outboxEvents.metadata}->>'messageId'`, legacy.messageId!)));
    return event;
  };
  await service.dispatchPending();
  expect((await readLegacyEvent())?.publishedAt).toBeNull();
  const legacyJob = await claimAutomation();
  if (!legacyJob?.lockToken) throw new Error("Legacy automation job was not claimed");
  await mail.processAutomation(legacyJob);
  await completeBackgroundJob(db, legacyJob.id, legacyJob.lockToken);
  await service.dispatchPending();
  const legacyEvent = await readLegacyEvent();
  expect(legacyEvent?.publishedAt).toBeInstanceOf(Date);
  expect(await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.eventId, legacyEvent!.id)))
    .toMatchObject([{ subscriptionId: subscription.id }]);
});

test("dispatches permanent failure notifications once to active owners and admins and isolates their feeds", async () => {
  const orgAdmin = { ...actor, userId: "org-admin" };
  await db.insert(user).values([
    { id: orgAdmin.userId, email: "admin@example.com", name: "Admin" },
    { id: "banned-admin", email: "banned@example.com", name: "Banned", banned: true },
  ]);
  await db.insert(member).values([
    { id: "org-admin-a", userId: orgAdmin.userId, organizationId: "a", role: "admin" },
    { id: "banned-admin-a", userId: "banned-admin", organizationId: "a", role: "admin" },
    { id: "bob-a", userId: "bob", organizationId: "a", role: "member" },
  ]);
  await db.insert(threads).values({ ...inboxScope, id: "failed-thread" });
  const messageId = "failed-message";
  await db.insert(messages).values({
    ...inboxScope, id: messageId, direction: "outbound", status: "sent", fromAddress: "alice@example.com",
    threadId: "failed-thread", rawStorageKey: "fixtures/failed", subject: "A delivery update",
  });
  const attemptId = "failure-attempt";
  const providerMessageId = "provider-failure";
  await db.insert(outboundAttempts).values({
    ...inboxScope, id: attemptId, messageId, providerConnectionId: "ingress",
    attemptNumber: 1, idempotencyKey: "failure", providerMessageId,
  });
  const providerEvents = (["bounced", "failed", "deferred"] as const).map((status) => ({
    id: `event-${status}`, type: `provider.${status}`, status,
    messageId: providerMessageId, recipients: [`${status}@example.net`], occurredAt: new Date(),
  }));
  const context = { db, authz, storage: new MemoryStreamingStorage() };
  await recordDeliveryEvents(context, "a", "ingress", providerEvents);
  await recordDeliveryEvents(context, "a", "ingress", providerEvents);
  await db.insert(deliveryEvents).values({
    providerConnectionId: "ingress", outboundAttemptId: attemptId, providerMessageId, providerEventId: "local-failure",
    providerEventType: "local.submission", recipientAddress: "submission@example.net", status: "failed", occurredAt: new Date(),
  });
  await db.insert(outboxEvents).values({
    ...inboxScope, eventType: "submission.failed", metadata: { messageId, attemptId, status: "failed" },
  });

  const worker = new WebhookDeliveryService(db);
  await worker.dispatchPending();
  await worker.dispatchPending();
  expect((await db.select({ userId: notifications.userId }).from(notifications)).map(({ userId }) => userId).sort())
    .toEqual(["alice", "alice", "alice", "org-admin", "org-admin", "org-admin"]);

  const feed = new NotificationService(db, authz);
  const aliceItems = (await feed.list(actor, { limit: 10 })).items;
  const orgAdminItems = (await feed.list(orgAdmin, { limit: 10 })).items;
  expect(aliceItems.map(({ data }) => data)).toEqual(expect.arrayContaining(["bounced", "failed", "submission"].map((recipient) => ({
    messageId, inboxId: inboxScope.inboxId, recipient: `${recipient}@example.net`, subject: "A delivery update",
  }))));
  expect(orgAdminItems.some(({ id }) => aliceItems.some((item) => item.id === id))).toBe(false);
  expect((await feed.list(other, { limit: 10 })).items).toEqual([]);
  expect((await feed.list({ ...actor, organizationId: "b" }, { limit: 10 })).items).toEqual([]);

  const first = await feed.list(actor, { limit: 1 });
  const next = await feed.list(actor, { limit: 2, cursor: first.nextCursor! });
  expect([...first.items, ...next.items]).toEqual(aliceItems);
  await feed.markRead(actor, [aliceItems[0]!.id, orgAdminItems[0]!.id]);
  expect(await feed.unreadCount(actor)).toBe(2);
  expect(await feed.unreadCount(orgAdmin)).toBe(3);
  await feed.markAllRead(actor);
  expect(await feed.unreadCount(actor)).toBe(0);
  expect(await feed.unreadCount(orgAdmin)).toBe(3);

  await db.delete(member).where(eq(member.id, "org-admin-a"));
  expect(await feed.unreadCount(orgAdmin)).toBe(0);
  expect((await feed.list(orgAdmin, { limit: 10 })).items).toEqual([]);
});
