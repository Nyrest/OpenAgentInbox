import { afterAll, beforeAll, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import {
  backgroundJobs, claimBackgroundJob, createDbClient, inboxes, organization, providerConnections, runMigrations,
} from "@openagentinbox/db";
import { eq } from "drizzle-orm";
import { handleClaim, retryBackoff } from "./runner";
import { ensureMailboxJobs } from "./mailbox-jobs";

const { db, close } = createDbClient({ pglite: new PGlite() });
beforeAll(async () => runMigrations(db));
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
