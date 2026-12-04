import { afterAll, beforeAll, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { SEARCH_BACKFILL_JOB, SEARCH_INDEX_JOB, WEBHOOK_DELIVERY_JOB, type MessageService, type ProviderService } from "@openagentinbox/core";
import {
  backgroundJobs, claimBackgroundJob, createDbClient, failBackgroundJob, inboxes, organization, providerConnections, runMigrations,
} from "@openagentinbox/db";
import { eq, inArray } from "drizzle-orm";
import { handleClaim, retryBackoff } from "./runner";
import { createMailboxHandlers, ensureMailboxJobs } from "./mailbox-jobs";
import { ensurePlatformJobs, WEBHOOK_DISPATCH_JOB } from "./platform-jobs";

const { db, close } = createDbClient({ pglite: new PGlite() });
beforeAll(async () => {
  await runMigrations(db);
  await db.insert(organization).values({ id: "worker-org", name: "Worker tenant", slug: "worker-tenant" });
  await db.insert(providerConnections).values([
    { id: "imap", organizationId: "worker-org", direction: "inbound", driver: "imap", name: "IMAP", encryptedConfig: { encrypted: "fixture" } },
    { id: "pop3", organizationId: "worker-org", direction: "inbound", driver: "pop3", name: "POP3", encryptedConfig: { encrypted: "fixture" } },
  ]);
  await db.insert(inboxes).values([
    { id: "imap-box", organizationId: "worker-org", email: "imap@example.com", inboundProviderId: "imap" },
    { id: "pop3-box", organizationId: "worker-org", email: "pop3@example.com", inboundProviderId: "pop3" },
    { id: "inactive-box", organizationId: "worker-org", email: "inactive@example.com", inboundProviderId: "pop3", active: false },
  ]);
});
afterAll(close);

test("repeats polling jobs and dead-letters exhausted handler failures with redacted errors", async () => {
  const [created] = await db.insert(backgroundJobs).values({
    jobType: "imap_poll", payload: {}, maxAttempts: 1,
  }).returning({ id: backgroundJobs.id });
  const options = { workerId: "runner", jobTypes: ["imap_poll"], leaseMs: 60_000 };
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

test("discovers active mailbox assignments once and resumes completed assignments", async () => {
  await ensureMailboxJobs(db);
  await ensureMailboxJobs(db);
  const tenantJobs = () => db.select().from(backgroundJobs).where(eq(backgroundJobs.organizationId, "worker-org"))
    .orderBy(backgroundJobs.jobType);
  const jobs = await tenantJobs();
  expect(jobs.map(({ jobType }) => jobType)).toEqual(["imap_idle_manager", "pop3_poll"]);
  await db.update(backgroundJobs).set({ status: "completed" }).where(eq(backgroundJobs.id, jobs[1]!.id));
  await ensureMailboxJobs(db);
  expect((await tenantJobs()).map(({ status }) => status)).toEqual(["pending", "pending"]);
  expect(await db.select().from(backgroundJobs).where(eq(backgroundJobs.jobType, "metrics_reconcile"))).toHaveLength(1);
});

test("discovers failed polling and reconciliation jobs after their cooldown without replacing them", async () => {
  await ensureMailboxJobs(db);
  const types = ["pop3_poll", "metrics_reconcile"];
  const read = () => db.select().from(backgroundJobs).where(inArray(backgroundJobs.jobType, types)).orderBy(backgroundJobs.jobType);
  const previous = await read();
  await db.update(backgroundJobs).set({ maxAttempts: 1 }).where(inArray(backgroundJobs.jobType, types));
  for (const jobType of types) {
    const claim = await claimBackgroundJob(db, { jobTypes: [jobType], workerId: "runner", leaseMs: 60_000 });
    if (!claim?.lockToken) throw new Error("Missing recurring claim");
    await ensureMailboxJobs(db);
    expect((await read()).find((job) => job.id === claim.id)).toMatchObject({ status: "running", lockToken: claim.lockToken });
    expect(await failBackgroundJob(db, claim.id, claim.lockToken, { retryAt: new Date(0), safeError: "Fixture failure" })).toBe(true);
  }
  await ensureMailboxJobs(db);
  expect((await read()).map(({ status }) => status)).toEqual(["failed", "failed"]);
  await db.update(backgroundJobs).set({ updatedAt: new Date(0) }).where(inArray(backgroundJobs.jobType, types));
  await ensureMailboxJobs(db);
  const recovered = await read();
  expect(recovered.map(({ id }) => id)).toEqual(previous.map(({ id }) => id));
  for (const job of recovered) expect(job).toMatchObject({ status: "pending", attempts: 0, lastError: null });
});

test("a legacy shared polling connection is paused even for jobs already queued", async () => {
  await ensureMailboxJobs(db);
  await db.update(inboxes).set({ active: true }).where(eq(inboxes.id, "inactive-box"));
  await ensureMailboxJobs(db);
  const current = await db.select().from(backgroundJobs).where(eq(backgroundJobs.jobType, "pop3_poll"));
  expect(current.map(({ payload }) => payload.inboxId)).toEqual(["pop3-box"]);
  const providers = {} as ProviderService;
  const messages = {} as MessageService;
  const handler = createMailboxHandlers(db, providers, messages).pop3.pop3_poll;
  const existing = current[0]!;
  await expect(handler({ ...existing, lockToken: "fixture" }, new AbortController().signal)).resolves.toBeUndefined();
  await db.update(inboxes).set({ active: false }).where(eq(inboxes.id, "inactive-box"));
});

test("restarts only failed platform dispatch and backfill jobs after the cooldown", async () => {
  const recurringTypes = [WEBHOOK_DISPATCH_JOB, SEARCH_BACKFILL_JOB];
  const individualTypes = [WEBHOOK_DELIVERY_JOB, SEARCH_INDEX_JOB];
  const read = (jobTypes: string[]) => db.select().from(backgroundJobs).where(inArray(backgroundJobs.jobType, jobTypes))
    .orderBy(backgroundJobs.jobType);
  await ensurePlatformJobs(db);
  const recurring = await read(recurringTypes);
  expect(recurring).toHaveLength(2);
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
  expect((await read(recurringTypes)).map(({ status }) => status)).toEqual(["failed", "failed"]);

  await db.update(backgroundJobs).set({ updatedAt: expired }).where(inArray(backgroundJobs.jobType, recurringTypes));
  await Promise.all([ensurePlatformJobs(db), ensurePlatformJobs(db)]);
  const restarted = await read(recurringTypes);
  expect(restarted.map(({ id }) => id)).toEqual(recurring.map(({ id }) => id));
  expect(restarted.map(({ status, attempts, lastError }) => ({ status, attempts, lastError }))).toEqual([
    { status: "pending", attempts: 0, lastError: null },
    { status: "pending", attempts: 0, lastError: null },
  ]);
  expect((await read(individualTypes)).map(({ status }) => status)).toEqual(["failed", "failed"]);
});
