import { MAIL_DECIDE_JOB, pruneWorkflowHistory, SEARCH_BACKFILL_JOB } from "@openagentinbox/core";
import { backgroundJobs, type Db } from "@openagentinbox/db";
import { STORAGE_CACHE_TTL_MS, type S3AttachmentStorage, type StorageCacheType } from "@openagentinbox/storage";
import { and, eq, gt, inArray, isNull, lte, sql } from "drizzle-orm";
import type { ClaimedJob, JobHandler } from "./runner";

export const WEBHOOK_DISPATCH_JOB = "webhook.dispatch";
export const METRICS_RECONCILE_JOB = "metrics_reconcile";
export const DOMAINS_RECHECK_JOB = "domains.recheck";
const WORKFLOW_RETENTION_JOB = "workflow.retention";
const INBOUND_STAGING_SWEEP_JOB = "storage.inbound-staging.sweep";
const STORAGE_CACHE_SWEEP_JOB = "storage.cache.sweep";
const storageCacheTypes = Object.keys(STORAGE_CACHE_TTL_MS) as StorageCacheType[];
const hourMs = 60 * 60_000;

export async function ensurePlatformJobs(db: Db): Promise<void> {
  await db.insert(backgroundJobs).values([
    { jobType: WEBHOOK_DISPATCH_JOB, idempotencyKey: "outbox", payload: {} },
    { jobType: DOMAINS_RECHECK_JOB, idempotencyKey: "pending-domains", payload: {} },
    { jobType: SEARCH_BACKFILL_JOB, idempotencyKey: "embeddings", payload: {} },
    { jobType: WORKFLOW_RETENTION_JOB, idempotencyKey: "retention", payload: {} },
    { jobType: INBOUND_STAGING_SWEEP_JOB, idempotencyKey: "staging", payload: {} },
    { jobType: INBOUND_STAGING_SWEEP_JOB, idempotencyKey: "automation-staging", payload: {} },
    ...storageCacheTypes.map((type) => ({ jobType: STORAGE_CACHE_SWEEP_JOB, idempotencyKey: type, payload: {} })),
  ]).onConflictDoUpdate({
    target: [backgroundJobs.jobType, backgroundJobs.idempotencyKey],
    targetWhere: isNull(backgroundJobs.organizationId),
    set: { status: "pending", attempts: 0, lastError: null, runAt: sql`now()`, updatedAt: sql`now()` },
    setWhere: and(eq(backgroundJobs.status, "failed"), lte(backgroundJobs.updatedAt, sql`now() - interval '1 minute'`)),
  });
}

export async function ensureMetricsJob(db: Db): Promise<void> {
  await db.insert(backgroundJobs).values({
    jobType: METRICS_RECONCILE_JOB, payload: {}, idempotencyKey: "delivery-correlation",
  }).onConflictDoUpdate({
    target: [backgroundJobs.jobType, backgroundJobs.idempotencyKey],
    targetWhere: isNull(backgroundJobs.organizationId),
    set: { status: "pending", attempts: 0, lastError: null, runAt: sql`now()`, updatedAt: sql`now()` },
    setWhere: sql`${backgroundJobs.status} = 'completed' or (
      ${backgroundJobs.status} = 'failed' and ${backgroundJobs.runAt} <= now()
      and ${backgroundJobs.updatedAt} <= now() - interval '1 minute'
    )`,
  });
}

async function advanceSweep(db: Db, job: ClaimedJob, next?: string): Promise<{ repeatAt: Date }> {
  await db.update(backgroundJobs).set({ payload: next ? { startAfter: next } : {} }).where(and(
    eq(backgroundJobs.id, job.id), eq(backgroundJobs.lockToken, job.lockToken),
    eq(backgroundJobs.status, "running"), gt(backgroundJobs.leaseExpiresAt, sql`now()`),
  ));
  return { repeatAt: new Date(Date.now() + (next ? 1000 : hourMs)) };
}

export function createMaintenanceHandlers(db: Db, storage: S3AttachmentStorage): Record<string, JobHandler> {
  return {
    [WORKFLOW_RETENTION_JOB]: async () => {
      const more = await pruneWorkflowHistory(db);
      return { repeatAt: new Date(Date.now() + (more ? 1000 : hourMs)) };
    },
    [INBOUND_STAGING_SWEEP_JOB]: async (job, signal) => {
      // Before enqueue commits the stage has no visible owner. The 24-hour grace
      // protects that upload window, after which unowned stages are treated as orphans.
      const cutoff = new Date(Date.now() - 24 * hourMs);
      const { startAfter } = job.payload;
      const cursor = typeof startAfter === "string" ? startAfter : undefined;
      const { next, failures } = job.idempotencyKey === "automation-staging"
        ? await storage.deleteExpiredAutomationStaging(cutoff, async keys => {
          // A failed job may own the only raw copy of acknowledged mail until replay.
          const key = sql<string>`${backgroundJobs.payload}->>'stageKey'`;
          const owners = await db.select({ key }).from(backgroundJobs).where(and(
            eq(backgroundJobs.jobType, MAIL_DECIDE_JOB), inArray(backgroundJobs.status, ["pending", "running", "failed"]),
            inArray(key, keys),
          ));
          return new Set(owners.map(row => row.key));
        }, cursor, signal)
        : await storage.deleteExpiredInboundStaging(cutoff, cursor, signal);
      signal.throwIfAborted();
      if (failures) console.error(JSON.stringify({ event: "worker.inbound_stage_cleanup_partial_failure", failures }));
      return advanceSweep(db, job, next);
    },
    [STORAGE_CACHE_SWEEP_JOB]: async (job, signal) => {
      const type = storageCacheTypes.find((cacheType) => cacheType === job.idempotencyKey);
      if (!type) throw new Error("Invalid storage cache cleanup job");
      const { startAfter } = job.payload;
      const { next, failures } = await storage.deleteExpiredCache(type, typeof startAfter === "string" ? startAfter : undefined, signal);
      signal.throwIfAborted();
      if (failures) console.error(JSON.stringify({ event: "worker.storage_cache_cleanup_partial_failure", type, failures }));
      return advanceSweep(db, job, next);
    },
  };
}
