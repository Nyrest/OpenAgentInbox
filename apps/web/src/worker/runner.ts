import { setTimeout as delay } from "node:timers/promises";
import {
  claimBackgroundJob, completeBackgroundJob, failBackgroundJob, renewBackgroundJob,
  repeatBackgroundJob, type backgroundJobs, type Db,
} from "@openagentinbox/db";

export type ClaimedJob = typeof backgroundJobs.$inferSelect & { lockToken: string };
export type JobHandler = (job: ClaimedJob, signal: AbortSignal) => Promise<{
  repeatAt?: Date;
  retryAt?: Date;
  /** Only constant diagnostic codes, never a raw exception or response. */
  retryCode?: string;
} | void>;

const LEASE_MS = 60_000;

export async function wait(ms: number, signal: AbortSignal): Promise<void> {
  try {
    await delay(ms, undefined, { signal });
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}

export function retryBackoff(attempt: number): number {
  return Math.min(60 * 60_000, 1000 * 2 ** Math.min(12, Math.max(0, attempt - 1)));
}

export async function handleClaim(
  db: Db, job: ClaimedJob, handler: JobHandler, signal: AbortSignal,
): Promise<void> {
  const work = new AbortController();
  const heartbeat = new AbortController();
  const keepLease = (async () => {
    while (!heartbeat.signal.aborted) {
      await wait(LEASE_MS / 3, heartbeat.signal);
      if (heartbeat.signal.aborted) return;
      try {
        if (await renewBackgroundJob(db, job.id, job.lockToken, LEASE_MS)) continue;
      } catch {
        // If ownership cannot be confirmed, ask the handler to stop.
      }
      work.abort();
      return;
    }
  })();

  try {
    const result = await handler(job, AbortSignal.any([signal, work.signal]));
    if (result?.retryAt) {
      await failBackgroundJob(db, job.id, job.lockToken, {
        safeError: result.retryCode ?? "Retryable provider outcome", retryAt: result.retryAt,
      });
    } else if (result?.repeatAt) {
      await repeatBackgroundJob(db, job.id, job.lockToken, result.repeatAt);
    } else {
      await completeBackgroundJob(db, job.id, job.lockToken);
    }
  } catch {
    const exhausted = job.attempts >= job.maxAttempts;
    await failBackgroundJob(db, job.id, job.lockToken, {
      safeError: "Job handler failed",
      retryAt: new Date(Date.now() + retryBackoff(job.attempts)),
    });
    console.error(JSON.stringify({
      event: exhausted ? "worker.job_dead_letter" : "worker.job_retry",
      jobId: job.id, jobType: job.jobType, attempt: job.attempts,
    }));
  } finally {
    heartbeat.abort();
    await keepLease;
  }
}

export async function runJobs(
  db: Db, workerId: string, handlers: Record<string, JobHandler>, signal: AbortSignal, jobSignal: AbortSignal,
): Promise<void> {
  const jobTypes = Object.keys(handlers);
  while (!signal.aborted) {
    try {
      const job = await claimBackgroundJob(db, { workerId, jobTypes, leaseMs: LEASE_MS });
      const handler = job && handlers[job.jobType];
      if (job?.lockToken && handler) {
        await handleClaim(db, { ...job, lockToken: job.lockToken }, handler, jobSignal);
      } else {
        await wait(1000, signal);
      }
    } catch {
      console.error(JSON.stringify({ event: "worker.queue_unavailable" }));
      await wait(2000, signal);
    }
  }
}
