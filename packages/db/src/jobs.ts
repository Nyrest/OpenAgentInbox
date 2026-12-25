import { and, desc, eq, gt, inArray, lte, sql } from "drizzle-orm";
import type { Db } from "./client";
import { attachments, messages } from "./schema/mail";
import { backgroundJobs as jobs } from "./schema/workflow";

export const ATTACHMENT_EXTRACT_JOB = "mail.extract";

const unlocked = { lockedAt: null, lockedBy: null, lockToken: null, leaseExpiresAt: null };
const now = sql`now()`;
const jobOutcome = { id: jobs.id, jobType: jobs.jobType, status: jobs.status };

async function failExhaustedExtractions(tx: Db, outcomes: Pick<typeof jobs.$inferSelect, keyof typeof jobOutcome>[]) {
  const ids = outcomes.filter(job => job.jobType === ATTACHMENT_EXTRACT_JOB && job.status === "failed").map(job => job.id);
  if (!ids.length) return;
  // A worker can finish extraction and crash before completing its lease.
  await tx.update(attachments).set({ extractionStatus: "failed", updatedAt: now })
    .from(messages).innerJoin(jobs, eq(jobs.organizationId, messages.organizationId))
    .where(and(inArray(jobs.id, ids), eq(attachments.messageId, messages.id),
      eq(attachments.id, sql`${jobs.payload}->>'attachmentId'`), eq(attachments.extractionStatus, "pending")));
}

export async function claimBackgroundJob(
  db: Db,
  options: { workerId: string; jobTypes: readonly string[]; leaseMs: number },
): Promise<typeof jobs.$inferSelect | null> {
  const { workerId, jobTypes, leaseMs } = options;
  if (!jobTypes.length) return null;
  if (!workerId || !Number.isSafeInteger(leaseMs) || leaseMs <= 0) throw new RangeError("Invalid background job lease");

  return db.transaction(async (tx) => {
    const allowedTypes = inArray(jobs.jobType, jobTypes);
    const exhausted = tx.select({ id: jobs.id }).from(jobs).where(and(
      allowedTypes,
      eq(jobs.status, "running"),
      lte(jobs.leaseExpiresAt, now),
      eq(jobs.attempts, jobs.maxAttempts),
    )).limit(100).for("update", { skipLocked: true });
    const failed = await tx.update(jobs).set({
      ...unlocked,
      status: "failed",
      lastError: "Lease expired on final attempt",
      updatedAt: now,
    }).where(inArray(jobs.id, exhausted)).returning(jobOutcome);
    await failExhaustedExtractions(tx, failed);

    const candidate = tx.select({ id: jobs.id }).from(jobs).where(and(
      allowedTypes,
      lte(jobs.runAt, now),
      sql`${jobs.attempts} < ${jobs.maxAttempts}`,
      sql`(${jobs.status} = 'pending' or (${jobs.status} = 'running' and ${jobs.leaseExpiresAt} <= now()))`,
    )).orderBy(desc(jobs.priority), jobs.runAt, jobs.id).limit(1).for("update", { skipLocked: true });
    const [job] = await tx.update(jobs).set({
      status: "running",
      attempts: sql`${jobs.attempts} + 1`,
      lockedAt: now,
      lockedBy: workerId,
      lockToken: crypto.randomUUID(),
      leaseExpiresAt: sql`now() + (${leaseMs} * interval '1 millisecond')`,
      updatedAt: now,
    }).where(inArray(jobs.id, candidate)).returning();
    return job ?? null;
  });
}

function activeLease(id: string, lockToken: string) {
  return and(eq(jobs.id, id), eq(jobs.status, "running"), eq(jobs.lockToken, lockToken), gt(jobs.leaseExpiresAt, now));
}

export async function completeBackgroundJob(db: Db, id: string, lockToken: string): Promise<boolean> {
  const [job] = await db.update(jobs).set({ ...unlocked, status: "completed", updatedAt: now })
    .where(activeLease(id, lockToken)).returning({ id: jobs.id });
  return !!job;
}

export async function failBackgroundJob(
  db: Db,
  id: string,
  lockToken: string,
  failure: { safeError: string; retryAt?: Date },
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const outcomes = await tx.update(jobs).set({
      ...unlocked,
      status: failure.retryAt
        ? sql`(case when ${jobs.attempts} < ${jobs.maxAttempts} then 'pending' else 'failed' end)::job_status`
        : "failed",
      runAt: failure.retryAt,
      lastError: failure.safeError,
      updatedAt: now,
    }).where(activeLease(id, lockToken)).returning(jobOutcome);
    await failExhaustedExtractions(tx, outcomes);
    return outcomes.length > 0;
  });
}

export async function renewBackgroundJob(db: Db, id: string, lockToken: string, leaseMs: number): Promise<boolean> {
  if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) throw new RangeError("Invalid background job lease");
  const [job] = await db.update(jobs).set({
    leaseExpiresAt: sql`now() + (${leaseMs} * interval '1 millisecond')`,
    updatedAt: now,
  }).where(activeLease(id, lockToken)).returning({ id: jobs.id });
  return !!job;
}

export async function repeatBackgroundJob(db: Db, id: string, lockToken: string, runAt: Date): Promise<boolean> {
  const [job] = await db.update(jobs).set({
    ...unlocked, status: "pending", runAt, attempts: 0, lastError: null, updatedAt: now,
  }).where(activeLease(id, lockToken)).returning({ id: jobs.id });
  return !!job;
}
