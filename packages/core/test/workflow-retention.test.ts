import { expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import {
  backgroundJobs, createDbClient, domains, eventSubscriptions, inboxes, messages, notifications, organization, outboxEvents,
  rateLimitWindows, runMigrations, threads, user, webhookDeliveries, workerHeartbeats,
} from "@openagentinbox/db";
import { ConflictError } from "@openagentinbox/shared";
import { MemoryStreamingStorage } from "@openagentinbox/storage";
import { AuthzService } from "../src/authz";
import { MAIL_SEND_JOB, queueOutbound } from "../src/outbound-mail";
import { WEBHOOK_DELIVERY_JOB } from "../src/webhook-delivery";
import { pruneWorkflowHistory } from "../src/workflow-retention";

test("retention prunes old terminal work and metadata while preserving delivery and send idempotency", async () => {
  const { db, close } = createDbClient({ pglite: new PGlite() });
  try {
    await runMigrations(db);
    const now = new Date("2026-06-01T00:00:00Z");
    const old = new Date("2026-01-01T00:00:00Z");
    const organizationId = "retention-org";
    const inboxId = "receipt-box";
    await db.insert(workerHeartbeats).values([
      { workerId: "stale", hostname: "old", startedAt: old, lastSeenAt: old },
      { workerId: "live", hostname: "active", startedAt: old, lastSeenAt: now },
    ]);
    await db.insert(rateLimitWindows).values([
      { key: "stale", windowStart: old, count: 1 }, { key: "live", windowStart: now, count: 1 },
    ]);
    await db.insert(organization).values({ id: organizationId, name: "Retention", slug: "retention" });
    await db.insert(user).values({ id: "retention-user", email: "retention@example.com", name: "Retention" });
    const notification = {
      userId: "retention-user", organizationId, kind: "organization.invitation", data: {},
    };
    const [, ...retainedNotifications] = await db.insert(notifications).values([
      { ...notification, createdAt: old, readAt: old },
      { ...notification, createdAt: old },
      { ...notification, createdAt: now, readAt: now },
    ]).returning({ id: notifications.id });
    await db.insert(domains).values({ id: "receipt-domain", organizationId, name: "example.com", status: "verified" });
    await db.insert(inboxes).values({ id: inboxId, organizationId, domainId: "receipt-domain", email: "receipt@example.com" });
    await db.insert(threads).values({ id: "active-thread", organizationId, inboxId });
    await db.insert(messages).values({
      id: "active-message", organizationId, inboxId, threadId: "active-thread", fromAddress: "receipt@example.com",
      rawStorageKey: "mail/active", direction: "outbound", status: "queued",
    });
    await db.insert(eventSubscriptions).values({
      id: "sub", organizationId, eventTypes: ["message.received"], expiresAt: now,
    });
    await db.insert(outboxEvents).values([
      { id: "unpublished", organizationId, eventType: "message.received", metadata: {}, occurredAt: old },
      ...["delivered", "pending", "unused"].map((id) => ({ id, organizationId, eventType: "message.received", metadata: {}, occurredAt: old, publishedAt: old })),
    ]);
    await db.insert(webhookDeliveries).values([
      { id: "delivery-done", organizationId, eventId: "delivered", subscriptionId: "sub", status: "delivered" },
      { id: "delivery-active", organizationId, eventId: "pending", subscriptionId: "sub" },
    ]);
    await db.insert(backgroundJobs).values([
      { id: "completed", jobType: "mail.extract", status: "completed", payload: {}, updatedAt: old },
      { id: "fresh", jobType: "mail.extract", status: "completed", payload: {}, updatedAt: now },
      { id: "queued", jobType: "mail.extract", payload: {}, updatedAt: old },
      { id: "webhook", jobType: WEBHOOK_DELIVERY_JOB, organizationId, status: "failed", payload: { deliveryId: "delivery-active" }, updatedAt: old },
      {
        id: "send", jobType: MAIL_SEND_JOB, organizationId, status: "completed", updatedAt: old,
        idempotencyKey: `${inboxId.length}:${inboxId}:retry-send`, payload: { messageId: "sent", fingerprint: "original", scheduledId: "schedule" },
      },
      {
        id: "unreconciled", jobType: MAIL_SEND_JOB, organizationId, status: "failed", updatedAt: old,
        idempotencyKey: `${inboxId.length}:${inboxId}:active-send`, payload: { messageId: "active-message", fingerprint: "active" },
      },
    ]);

    await Promise.all([pruneWorkflowHistory(db, now), pruneWorkflowHistory(db, now)]);
    expect(await db.select({ workerId: workerHeartbeats.workerId }).from(workerHeartbeats)).toEqual([{ workerId: "live" }]);
    expect(await db.select({ key: rateLimitWindows.key }).from(rateLimitWindows)).toEqual([{ key: "live" }]);
    expect(await db.select({ id: notifications.id }).from(notifications)).toEqual(expect.arrayContaining(retainedNotifications));
    expect(await db.select({ id: notifications.id }).from(notifications)).toHaveLength(2);
    expect((await db.select({ id: backgroundJobs.id }).from(backgroundJobs)).map(({ id }) => id).sort())
      .toEqual(["fresh", "queued", "unreconciled", "webhook"]);
    expect((await db.select({ id: outboxEvents.id }).from(outboxEvents)).map(({ id }) => id).sort()).toEqual(["pending", "unpublished"]);
    expect(await db.select({ id: webhookDeliveries.id }).from(webhookDeliveries)).toEqual([{ id: "delivery-active" }]);

    const authz = new AuthzService(db, {
      verifySession: async () => null, verifyApiKey: async () => null, verifyOAuthToken: async () => null,
    });
    const context = { db, authz, storage: new MemoryStreamingStorage() };
    const retry = { inboxId, idempotencyKey: "retry-send", fingerprint: "original" };
    await expect(queueOutbound(context, retry, undefined, organizationId)).resolves.toEqual({
      duplicate: true, messageId: "sent", jobId: "send", scheduledId: "schedule",
    });
    await expect(queueOutbound(context, { ...retry, fingerprint: "changed" }, undefined, organizationId)).rejects.toBeInstanceOf(ConflictError);
    await expect(queueOutbound(context, retry, undefined, "other-org")).rejects.toThrow();
  } finally {
    await close();
  }
}, 30_000);
