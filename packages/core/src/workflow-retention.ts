import { mcpEventStreams, mcpEventSubscriptions, notifications, rateLimitWindows, workerHeartbeats, type Db } from "@openagentinbox/db";
import { and, inArray, isNotNull, lt, or, sql } from "drizzle-orm";
import { MAIL_DECIDE_JOB } from "./mail-storage";
import { MAIL_SEND_JOB } from "./outbound-mail";
import { SEARCH_INDEX_JOB } from "./search-index";
import { WEBHOOK_DELIVERY_JOB } from "./webhook-delivery";

const batchSize = 500;
const oneDay = 24 * 60 * 60_000;

export async function pruneWorkflowHistory(db: Db, now = new Date()): Promise<boolean> {
  const dayAgo = new Date(now.getTime() - oneDay);
  await db.delete(workerHeartbeats).where(lt(workerHeartbeats.lastSeenAt, dayAgo));
  await db.delete(rateLimitWindows).where(lt(rateLimitWindows.windowStart, dayAgo));
  await db.delete(mcpEventStreams).where(lt(mcpEventStreams.expiresAt, now));
  await db.delete(mcpEventSubscriptions).where(or(
    lt(mcpEventSubscriptions.expiresAt, now), isNotNull(mcpEventSubscriptions.revokedAt)));
  await db.update(mcpEventSubscriptions).set({ previousSecret: null, rotateUntil: null })
    .where(lt(mcpEventSubscriptions.rotateUntil, now));
  const jobCutoff = new Date(now.getTime() - 30 * oneDay).toISOString();
  const eventCutoff = new Date(now.getTime() - 90 * oneDay).toISOString();
  const { rows: [jobs] } = await db.execute<{ removed: number }>(sql`
    with eligible as (
      select job.id from background_jobs job
      where job.status in ('completed', 'failed') and job.updated_at < ${jobCutoff}::timestamptz
        and not exists (
          select 1 from scheduled_messages schedule where schedule.job_id = job.id
          and schedule.status in ('scheduled', 'queued')
        )
        and not case job.job_type
          when ${MAIL_DECIDE_JOB} then job.status = 'failed'
          when ${MAIL_SEND_JOB} then (
            job.organization_id is not null and job.idempotency_key is not null and (
              jsonb_typeof(job.payload->'fingerprint') is distinct from 'string'
              or jsonb_typeof(job.payload->'messageId') is distinct from 'string'
              or exists (select 1 from messages message where message.id = job.payload->>'messageId'
                and message.organization_id = job.organization_id and message.status in ('queued', 'sending'))
            )
          )
          when ${WEBHOOK_DELIVERY_JOB} then exists (
            select 1 from webhook_deliveries delivery where delivery.id = job.payload->>'deliveryId'
              and delivery.organization_id = job.organization_id and delivery.status = 'pending'
          )
          when ${SEARCH_INDEX_JOB} then job.status = 'failed' and exists (
            select 1 from messages message, ai_provider_configs config where message.id = job.payload->>'messageId'
              and message.organization_id = job.organization_id and config.id = job.payload->>'configId'
          )
          else false end
      order by job.updated_at, job.id limit ${batchSize} for update of job skip locked
    ), removed as (
      delete from background_jobs job using eligible where job.id = eligible.id returning job.*
    ), archived as (
      insert into outbound_send_receipts (job_id, organization_id, idempotency_key, fingerprint, message_id, scheduled_id)
      select id, organization_id, idempotency_key, payload->>'fingerprint', payload->>'messageId', payload->>'scheduledId'
      from removed where job_type = ${MAIL_SEND_JOB} and organization_id is not null and idempotency_key is not null
    ) select count(*)::int as removed from removed
  `);
  const { rows: [events] } = await db.execute<{ removed: number }>(sql`
    with eligible as (
      select event.id from outbox_events event
      where event.published_at < ${eventCutoff}::timestamptz
        and not exists (select 1 from webhook_deliveries delivery where delivery.event_id = event.id
          and delivery.organization_id = event.organization_id and delivery.status = 'pending')
      order by event.published_at, event.id limit ${batchSize} for update of event skip locked
    ), removed as (
      delete from outbox_events event using eligible where event.id = eligible.id returning 1
    ) select count(*)::int as removed from removed
  `);
  const expired = db.select({ id: notifications.id }).from(notifications)
    .where(and(isNotNull(notifications.readAt), lt(notifications.createdAt, new Date(eventCutoff))))
    .orderBy(notifications.createdAt, notifications.id).limit(batchSize).for("update", { skipLocked: true });
  const removed = await db.delete(notifications).where(inArray(notifications.id, expired)).returning({ id: notifications.id });
  return jobs?.removed === batchSize || events?.removed === batchSize || removed.length === batchSize;
}
