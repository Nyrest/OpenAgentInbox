import { afterAll, beforeAll, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { createAttachmentStorage } from "@openagentinbox/storage";
import { MAIL_DECIDE_JOB, SEARCH_BACKFILL_JOB, SEARCH_INDEX_JOB, WEBHOOK_DELIVERY_JOB } from "@openagentinbox/core";
import {
  backgroundJobs, claimBackgroundJob, createDbClient, failBackgroundJob, runMigrations,
} from "@openagentinbox/db";
import { eq, inArray } from "drizzle-orm";
import { handleClaim, retryBackoff, runJobs } from "./runner";
import { createMaintenanceHandlers, DOMAINS_RECHECK_JOB, ensureMetricsJob, ensurePlatformJobs, METRICS_RECONCILE_JOB, WEBHOOK_DISPATCH_JOB } from "./platform-jobs";

const { db, close } = createDbClient({ pglite: new PGlite() });
beforeAll(() => runMigrations(db));
afterAll(close);

test("staging sweep deletes aged unowned or completed decision objects only", async () => {
  const stage = () => `mail/org/box/automation-staging/${crypto.randomUUID()}.eml`;
  const pending = stage(), running = stage(), failed = stage(), completed = stage(), orphan = stage(), recent = stage();
  const keep = [pending, running, failed, recent, "mail/org/box/raw/" + crypto.randomUUID() + ".eml", "mail/org/box/automation-staging/bad.eml"];
  await db.insert(backgroundJobs).values([
    { jobType: MAIL_DECIDE_JOB, payload: { stageKey: pending } },
    { jobType: MAIL_DECIDE_JOB, payload: { stageKey: running }, status: "running", lockedAt: new Date(),
      lockedBy: "runner", lockToken: crypto.randomUUID(), leaseExpiresAt: new Date(Date.now() + 60000) },
    { jobType: MAIL_DECIDE_JOB, payload: { stageKey: failed }, status: "failed" },
    { jobType: MAIL_DECIDE_JOB, payload: { stageKey: completed }, status: "completed" },
  ]);
  let deleted = "";
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (request.method === "POST") {
      deleted = await request.text();
      return new Response("<DeleteResult/>");
    }
    const contents = [...keep, orphan, completed].map(key =>
      `<Contents><Key>${key}</Key><LastModified>${(key === recent ? new Date() : new Date(0)).toISOString()}</LastModified></Contents>`);
    return new Response(`<ListBucketResult><IsTruncated>false</IsTruncated>${contents.join("")}</ListBucketResult>`);
  } });
  try {
    const storage = createAttachmentStorage({ S3_ENDPOINT: server.url.origin, S3_REGION: "us-east-1", S3_BUCKET: "attachments",
      S3_ACCESS_KEY_ID: "test-access", S3_SECRET_ACCESS_KEY: "test-secret", S3_FORCE_PATH_STYLE: true });
    const type = "storage.inbound-staging.sweep";
    await ensurePlatformJobs(db);
    await db.update(backgroundJobs).set({ priority: 5 }).where(eq(backgroundJobs.idempotencyKey, "automation-staging"));
    const job = await claimBackgroundJob(db, { jobTypes: [type], workerId: "sweep", leaseMs: 60000 });
    if (!job?.lockToken) throw new Error("Missing sweep claim");
    await createMaintenanceHandlers(db, storage)[type]!({ ...job, lockToken: job.lockToken }, new AbortController().signal);
    expect(deleted).toContain(orphan);
    expect(deleted).toContain(completed);
    for (const key of keep) expect(deleted).not.toContain(key);
  } finally {
    await server.stop(true);
  }
});

test("drains an in-flight job without claiming the next job after shutdown", async () => {
  const jobType = "fixture.drain";
  await db.insert(backgroundJobs).values([{ jobType, payload: {} }, { jobType, payload: {} }]);
  const shutdown = new AbortController();
  const active = Promise.withResolvers<AbortSignal>();
  const finish = Promise.withResolvers<void>();
  const running = runJobs(db, "draining-worker", {
    [jobType]: async (_job, signal) => {
      active.resolve(signal);
      await finish.promise;
    },
  }, shutdown.signal, new AbortController().signal);
  const signal = await active.promise;
  shutdown.abort();
  try {
    expect(signal.aborted).toBe(false);
  } finally {
    finish.resolve();
    await running;
  }
  const jobs = await db.select({ status: backgroundJobs.status }).from(backgroundJobs).where(eq(backgroundJobs.jobType, jobType));
  expect(jobs.map(({ status }) => status).sort()).toEqual(["completed", "pending"]);
});

test("repeats recurring jobs and dead-letters exhausted handler failures with redacted errors", async () => {
  const [created] = await db.insert(backgroundJobs).values({
    jobType: "fixture.recurring", payload: {}, maxAttempts: 1,
  }).returning({ id: backgroundJobs.id });
  const options = { workerId: "runner", jobTypes: ["fixture.recurring"], leaseMs: 60_000 };
  const claim = await claimBackgroundJob(db, options);
  const stop = new AbortController();
  if (!claim?.lockToken || !created) throw new Error("Missing claim");
  await handleClaim(db, { ...claim, lockToken: claim.lockToken }, async () => ({ repeatAt: new Date(0) }), stop.signal);

  const repeated = await claimBackgroundJob(db, options);
  expect(repeated).toMatchObject({ id: created.id, attempts: 1 });
  expect(repeated?.lockToken).not.toBe(claim.lockToken);
  if (!repeated?.lockToken) throw new Error("Missing repeat claim");
  await handleClaim(db, { ...repeated, lockToken: repeated.lockToken }, async () => {
    throw new Error("sensitive runtime error");
  }, stop.signal);
  const [failed] = await db.select().from(backgroundJobs).where(eq(backgroundJobs.id, created.id));
  expect(failed).toMatchObject({ status: "failed", attempts: 1, lockToken: null, lastError: "Job handler failed" });
  expect(await claimBackgroundJob(db, options)).toBeNull();
  expect(retryBackoff(3)).toBe(4000);
  expect(retryBackoff(100)).toBe(60 * 60_000);
});

test("discovers one delivery reconciliation job and restarts completed or cooled-down jobs", async () => {
  const read = () => db.select().from(backgroundJobs).where(eq(backgroundJobs.jobType, METRICS_RECONCILE_JOB));
  await ensureMetricsJob(db);
  await ensureMetricsJob(db);
  const jobs = await read();
  expect(jobs).toHaveLength(1);
  const id = jobs[0]!.id;
  await db.update(backgroundJobs).set({ status: "completed", maxAttempts: 1 }).where(eq(backgroundJobs.id, id));
  await ensureMetricsJob(db);
  expect((await read())[0]).toMatchObject({ id, status: "pending", attempts: 0 });
  const claim = await claimBackgroundJob(db, { jobTypes: [METRICS_RECONCILE_JOB], workerId: "runner", leaseMs: 60_000 });
  if (!claim?.lockToken) throw new Error("Missing reconciliation claim");
  await ensureMetricsJob(db);
  expect((await read())[0]).toMatchObject({ id, status: "running", lockToken: claim.lockToken });
  expect(await failBackgroundJob(db, id, claim.lockToken, { retryAt: new Date(0), safeError: "Fixture failure" })).toBe(true);
  await ensureMetricsJob(db);
  expect((await read())[0]).toMatchObject({ id, status: "failed" });
  await db.update(backgroundJobs).set({ updatedAt: new Date(0) }).where(eq(backgroundJobs.id, id));
  await ensureMetricsJob(db);
  expect((await read())[0]).toMatchObject({ id, status: "pending", attempts: 0, lastError: null });
});

test("restarts only failed platform jobs after the cooldown", async () => {
  const recurringTypes = [DOMAINS_RECHECK_JOB, WEBHOOK_DISPATCH_JOB, SEARCH_BACKFILL_JOB];
  const individualTypes = [WEBHOOK_DELIVERY_JOB, SEARCH_INDEX_JOB];
  const read = (jobTypes: string[]) => db.select().from(backgroundJobs).where(inArray(backgroundJobs.jobType, jobTypes))
    .orderBy(backgroundJobs.jobType);
  await ensurePlatformJobs(db);
  const recurring = await read(recurringTypes);
  expect(recurring).toHaveLength(recurringTypes.length);
  await db.update(backgroundJobs).set({ maxAttempts: 1 }).where(inArray(backgroundJobs.jobType, recurringTypes));

  for (const jobType of recurringTypes) {
    const claim = await claimBackgroundJob(db, { jobTypes: [jobType], workerId: "runner", leaseMs: 60_000 });
    if (!claim?.lockToken) throw new Error("Missing platform claim");
    await ensurePlatformJobs(db);
    const [running] = await read([jobType]);
    expect(running).toMatchObject({ status: "running", attempts: 1, lockToken: claim.lockToken });
    expect(await failBackgroundJob(db, claim.id, claim.lockToken, { retryAt: new Date(0), safeError: "Fixture failure" })).toBe(true);
  }

  const expired = new Date(Date.now() - 5 * 60_000);
  await db.insert(backgroundJobs).values(individualTypes.map((jobType) => ({
    jobType, idempotencyKey: "individual", payload: {}, status: "failed" as const, attempts: 5, updatedAt: expired,
  })));
  await ensurePlatformJobs(db);
  expect((await read(recurringTypes)).every(({ status }) => status === "failed")).toBe(true);

  await db.update(backgroundJobs).set({ updatedAt: expired }).where(inArray(backgroundJobs.jobType, recurringTypes));
  await Promise.all([ensurePlatformJobs(db), ensurePlatformJobs(db)]);
  const restarted = await read(recurringTypes);
  expect(restarted.map(({ id }) => id)).toEqual(recurring.map(({ id }) => id));
  expect(restarted.map(({ status, attempts, lastError }) => ({ status, attempts, lastError })))
    .toEqual(recurringTypes.map(() => ({ status: "pending", attempts: 0, lastError: null })));
  expect((await read(individualTypes)).map(({ status }) => status)).toEqual(["failed", "failed"]);
});
