import { SEARCH_BACKFILL_JOB } from "@openagentinbox/core";
import { backgroundJobs, type Db } from "@openagentinbox/db";
import { and, eq, isNull, lte, sql } from "drizzle-orm";

export const WEBHOOK_DISPATCH_JOB = "webhook.dispatch";

export async function ensurePlatformJobs(db: Db): Promise<void> {
  await db.insert(backgroundJobs).values([
    { jobType: WEBHOOK_DISPATCH_JOB, idempotencyKey: "outbox", payload: {} },
    { jobType: SEARCH_BACKFILL_JOB, idempotencyKey: "embeddings", payload: {} },
  ]).onConflictDoUpdate({
    target: [backgroundJobs.jobType, backgroundJobs.idempotencyKey],
    targetWhere: isNull(backgroundJobs.organizationId),
    set: { status: "pending", attempts: 0, lastError: null, runAt: sql`now()`, updatedAt: sql`now()` },
    setWhere: and(eq(backgroundJobs.status, "failed"), lte(backgroundJobs.updatedAt, sql`now() - interval '1 minute'`)),
  });
}
