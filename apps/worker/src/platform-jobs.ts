import { pruneWorkflowHistory, SEARCH_BACKFILL_JOB } from "@openagentinbox/core";
import { backgroundJobs, type Db } from "@openagentinbox/db";
import type { S3AttachmentStorage } from "@openagentinbox/storage";
import { and, eq, gt, isNull, lte, sql } from "drizzle-orm";
import type { JobHandler } from "./runner";

export const WEBHOOK_DISPATCH_JOB = "webhook.dispatch";
const WORKFLOW_RETENTION_JOB = "workflow.retention";
const INBOUND_STAGING_SWEEP_JOB = "storage.inbound-staging.sweep";
const hourMs = 60 * 60_000;

export async function ensurePlatformJobs(db: Db): Promise<void> {
  await db.insert(backgroundJobs).values([
    { jobType: WEBHOOK_DISPATCH_JOB, idempotencyKey: "outbox", payload: {} },
    { jobType: SEARCH_BACKFILL_JOB, idempotencyKey: "embeddings", payload: {} },
    { jobType: WORKFLOW_RETENTION_JOB, idempotencyKey: "retention", payload: {} },
    { jobType: INBOUND_STAGING_SWEEP_JOB, idempotencyKey: "staging", payload: {} },
  ]).onConflictDoUpdate({
    target: [backgroundJobs.jobType, backgroundJobs.idempotencyKey],
    targetWhere: isNull(backgroundJobs.organizationId),
    set: { status: "pending", attempts: 0, lastError: null, runAt: sql`now()`, updatedAt: sql`now()` },
    setWhere: and(eq(backgroundJobs.status, "failed"), lte(backgroundJobs.updatedAt, sql`now() - interval '1 minute'`)),
  });
}

export function createMaintenanceHandlers(db: Db, storage: S3AttachmentStorage): Record<string, JobHandler> {
  return {
    [WORKFLOW_RETENTION_JOB]: async () => {
      const more = await pruneWorkflowHistory(db);
      return { repeatAt: new Date(Date.now() + (more ? 1000 : hourMs)) };
    },
    [INBOUND_STAGING_SWEEP_JOB]: async (job, signal) => {
      const cutoff = new Date(Date.now() - 24 * hourMs);
      const { startAfter } = job.payload;
      const { next, failures } = await storage.deleteExpiredInboundStaging(cutoff, typeof startAfter === "string" ? startAfter : undefined, signal);
      signal.throwIfAborted();
      if (failures) console.error(JSON.stringify({ event: "worker.inbound_stage_cleanup_partial_failure", failures }));
      await db.update(backgroundJobs).set({ payload: next ? { startAfter: next } : {} }).where(and(
        eq(backgroundJobs.id, job.id), eq(backgroundJobs.lockToken, job.lockToken),
        eq(backgroundJobs.status, "running"), gt(backgroundJobs.leaseExpiresAt, sql`now()`),
      ));
      return { repeatAt: new Date(Date.now() + (next ? 1000 : hourMs)) };
    },
  };
}
