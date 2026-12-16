import {
  backgroundJobs, decryptSecret, eventSubscriptions, messageLabels, messageRecipients, messages,
  outboxEvents, webhookDeliveries, type Db,
} from "@openagentinbox/db";
import { pinnedHttpRequest } from "@openagentinbox/shared/pinned-http";
import { SsrfBlockedError } from "@openagentinbox/shared";
import { assertSafeExternalUrl, type HostResolver } from "@openagentinbox/shared/ssrf";
import { and, eq, gt, inArray, isNull, lte, ne, notExists, or, sql } from "drizzle-orm";
import { Webhook } from "standardwebhooks";
import { canonicalEventType, eventMetadata } from "./event-input";
import { subscriptionLabelIds } from "./event-service";
import { MAIL_AUTOMATION_JOB } from "./inbound-mail";
import { deliverMcpEvent, dispatchMcpEvents } from "./mcp-event-webhook";
import { notifyDeliveryFailure } from "./notification-service";

export const WEBHOOK_DELIVERY_JOB = "webhook.deliver";
type Job = typeof backgroundJobs.$inferSelect;
type Event = typeof outboxEvents.$inferSelect;
type HttpDispatch = typeof pinnedHttpRequest;
const maxAttempts = 8;

function matchesLabels(filter: string[], labels: string[]) {
  return filter.length === 0 || filter.some((id) => labels.includes(id));
}

export class WebhookDeliveryService {
  constructor(
    private readonly db: Db,
    private readonly options: { request?: HttpDispatch; resolveHostname?: HostResolver; encryptionKey?: string } = {},
  ) {}

  async dispatchPending(): Promise<number> {
    const dispatched = await this.db.transaction(async (tx) => {
      // Jobs whose final lease expired cannot enter their handler again.
      await tx.execute(sql`
        update ${webhookDeliveries} as delivery
        set status = 'failed', last_error = 'Delivery attempt limit reached', updated_at = now()
        from ${backgroundJobs} as job
        where job.job_type = ${WEBHOOK_DELIVERY_JOB} and job.status = 'failed'
          and job.organization_id = delivery.organization_id
          and job.payload->>'deliveryId' = delivery.id and delivery.status = 'pending'
      `);
      // Older receipts can still have labels waiting in a pre-upgrade automation job.
      const pendingLegacyLabels = tx.select({ id: backgroundJobs.id }).from(backgroundJobs).where(and(
        eq(backgroundJobs.organizationId, outboxEvents.organizationId),
        eq(backgroundJobs.jobType, MAIL_AUTOMATION_JOB),
        eq(backgroundJobs.idempotencyKey, sql`${outboxEvents.metadata}->>'messageId'`),
        inArray(backgroundJobs.status, ["pending", "running"]),
        sql`${backgroundJobs.payload}->>'labelsApplied' is distinct from 'true'`,
      ));
      const events = await tx.select().from(outboxEvents).where(and(isNull(outboxEvents.publishedAt),
        or(ne(outboxEvents.eventType, "message.received"), notExists(pendingLegacyLabels))))
        .orderBy(outboxEvents.occurredAt, outboxEvents.id).limit(50).for("update", { skipLocked: true });
      const now = new Date();
      for (const event of events) {
        await notifyDeliveryFailure(tx, event);
        const subscriptions = await tx.select().from(eventSubscriptions)
          .where(and(eq(eventSubscriptions.organizationId, event.organizationId),
            or(isNull(eventSubscriptions.inboxId), event.inboxId ? eq(eventSubscriptions.inboxId, event.inboxId) : undefined),
            isNull(eventSubscriptions.revokedAt), lte(eventSubscriptions.createdAt, event.occurredAt),
            gt(eventSubscriptions.expiresAt, now), sql`${eventSubscriptions.targetUrl} is not null`));
        const candidates = subscriptions.filter((subscription) =>
          subscription.eventTypes.some((type) => canonicalEventType(type) === canonicalEventType(event.eventType)));
        const messageId = eventMetadata(event.metadata).messageId;
        const assigned = messageId && event.inboxId && candidates.some(({ filters }) => subscriptionLabelIds(filters).length)
          ? await tx.select({ id: messageLabels.labelId }).from(messageLabels)
            .where(and(eq(messageLabels.inboxId, event.inboxId), eq(messageLabels.messageId, messageId)))
          : [];
        const selected = candidates.filter((subscription) =>
          matchesLabels(subscriptionLabelIds(subscription.filters), assigned.map(({ id }) => id)));
        if (selected.length) {
          const deliveries = await tx.insert(webhookDeliveries).values(selected.map((subscription) => ({
            organizationId: event.organizationId, eventId: event.id, subscriptionId: subscription.id, nextRetryAt: now,
          }))).onConflictDoNothing().returning({ id: webhookDeliveries.id });
          if (deliveries.length) await tx.insert(backgroundJobs).values(deliveries.map(({ id }) => ({
            organizationId: event.organizationId, jobType: WEBHOOK_DELIVERY_JOB,
            idempotencyKey: id, payload: { deliveryId: id }, maxAttempts,
          }))).onConflictDoNothing();
        }
      }
      if (events.length) await tx.update(outboxEvents).set({ publishedAt: now })
        .where(inArray(outboxEvents.id, events.map(({ id }) => id)));
      return events.length;
    });
    return dispatched + await dispatchMcpEvents(this.db, WEBHOOK_DELIVERY_JOB);
  }

  async deliver(job: Job, signal?: AbortSignal): Promise<{ retryAt?: Date; repeatAt?: Date }> {
    if (job.jobType === WEBHOOK_DELIVERY_JOB && job.payload.mcpSubscriptionId) {
      return deliverMcpEvent(this.db, this.options, job, signal);
    }
    const { deliveryId } = job.payload;
    if (job.jobType !== WEBHOOK_DELIVERY_JOB || !job.organizationId || typeof deliveryId !== "string" || !job.lockToken) return {};
    const condition = and(eq(webhookDeliveries.id, deliveryId),
      eq(webhookDeliveries.organizationId, job.organizationId), eq(webhookDeliveries.status, "pending"));
    const [row] = await this.db.select({ delivery: webhookDeliveries, event: outboxEvents, subscription: eventSubscriptions })
      .from(webhookDeliveries)
      .innerJoin(outboxEvents, and(eq(outboxEvents.id, webhookDeliveries.eventId),
        eq(outboxEvents.organizationId, webhookDeliveries.organizationId)))
      .innerJoin(eventSubscriptions, and(eq(eventSubscriptions.id, webhookDeliveries.subscriptionId),
        eq(eventSubscriptions.organizationId, webhookDeliveries.organizationId)))
      .where(condition);
    if (!row) return {};
    const { subscription, event, delivery } = row;
    const lease = () => this.db.select({ id: backgroundJobs.id }).from(backgroundJobs).where(and(
      eq(backgroundJobs.id, job.id), eq(backgroundJobs.status, "running"), eq(backgroundJobs.lockToken, job.lockToken!),
      gt(backgroundJobs.leaseExpiresAt, new Date()),
    ));
    if (subscription.revokedAt || subscription.expiresAt <= new Date() || !subscription.targetUrl || !subscription.encryptedSigningSecret) {
      await this.db.update(webhookDeliveries).set({ status: "failed", lastError: "Subscription is inactive", updatedAt: new Date() })
        .where(and(condition, sql`exists (${lease()})`));
      return {};
    }

    let status: number | null = null;
    let failure: string | null = null;
    let blocked = false;
    try {
      const body = JSON.stringify(await this.payload(event));
      await assertSafeExternalUrl(subscription.targetUrl, this.options.resolveHostname);
      signal?.throwIfAborted();
      const [active] = await this.db.update(webhookDeliveries).set({
        attemptCount: sql`${webhookDeliveries.attemptCount} + 1`, updatedAt: new Date(),
      }).where(and(condition, sql`exists (${lease()})`, sql`exists (
        select 1 from ${eventSubscriptions} where ${eventSubscriptions.id} = ${delivery.subscriptionId}
          and ${eventSubscriptions.revokedAt} is null and ${eventSubscriptions.expiresAt} > now()
      )`)).returning({ id: webhookDeliveries.id });
      if (!active) throw new Error("Delivery is no longer active");
      const sentAt = new Date();
      const signature = new Webhook(decryptSecret(subscription.encryptedSigningSecret, this.options.encryptionKey))
        .sign(event.id, sentAt, body);
      const request = this.options.request ?? pinnedHttpRequest;
      const response = await request(subscription.targetUrl, {
        method: "POST", body, signal, timeoutMs: 15_000, maxResponseBytes: 0,
        resolveHostname: this.options.resolveHostname,
        headers: {
          "Content-Type": "application/json",
          "webhook-id": event.id,
          "webhook-timestamp": String(Math.floor(sentAt.getTime() / 1000)),
          "webhook-signature": signature,
        },
      });
      status = response.status;
      if (!response.ok) failure = "Webhook receiver rejected the delivery";
    } catch (error) {
      blocked = error instanceof SsrfBlockedError;
      failure = blocked ? "Webhook destination blocked" : "Webhook delivery failed";
    }

    const now = new Date();
    const retryAt = failure && !blocked && job.attempts < job.maxAttempts
      ? new Date(now.getTime() + Math.min(3600_000, 30_000 * 2 ** Math.max(0, job.attempts - 1)))
      : undefined;
    await this.db.update(webhookDeliveries).set({
      status: failure ? retryAt ? "pending" : "failed" : "delivered",
      deliveredAt: failure ? null : now, updatedAt: now, nextRetryAt: retryAt ?? now,
      responseStatus: status, lastError: failure,
    }).where(and(condition, sql`exists (${lease()})`));
    return { retryAt };
  }

  private async payload(event: Event) {
    const metadata = eventMetadata(event.metadata);
    const [message] = metadata.messageId && event.inboxId
      ? await this.db.select({
        id: messages.id, subject: messages.subject, from: messages.fromAddress, threadId: messages.threadId,
      }).from(messages).where(and(eq(messages.id, metadata.messageId), eq(messages.organizationId, event.organizationId),
        eq(messages.inboxId, event.inboxId)))
      : [];
    const recipients = message ? await this.db.select({ address: messageRecipients.email }).from(messageRecipients)
      .where(and(eq(messageRecipients.messageId, message.id), eq(messageRecipients.kind, "to")))
      .orderBy(messageRecipients.position).limit(100) : [];
    return {
      id: event.id, type: canonicalEventType(event.eventType), timestamp: event.occurredAt.toISOString(),
      organizationId: event.organizationId, inboxId: event.inboxId,
      data: message ? {
        ...metadata, messageId: message.id, threadId: message.threadId, subject: message.subject.slice(0, 512),
        from: message.from, to: recipients.map(({ address }) => address),
      } : metadata,
    };
  }
}
