import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { apiKey } from "@better-auth/api-key";
import { oauthProvider } from "@better-auth/oauth-provider";
import { passkey } from "@better-auth/passkey";
import { PGlite } from "@electric-sql/pglite";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { getAuthTables } from "better-auth/db";
import { admin, lastLoginMethod, organization as organizationPlugin, twoFactor } from "better-auth/plugins";
import { eq, getTableColumns, isTable, sql } from "drizzle-orm";
import journal from "../migrations/meta/_journal.json";
import {
  account, attachments, backgroundJobs, claimBackgroundJob, completeBackgroundJob, createDbClient, createInitialAdmin, domains,
  encryptSecret, failBackgroundJob, hasPlatformAdmin, inboxes, inboundDedup, issueInitialSetupToken, member, messages,
  messageSearchDocuments, organization, platformSettings, runMigrations, schema, threads, user, verifyEncryptionKey, verifyInitialSetupToken,
} from "./index";

const client = createDbClient({ pglite: new PGlite() });
const { db } = client;
const auth = betterAuth({
  database: drizzleAdapter(db, { provider: "pg", schema }),
  baseURL: "http://localhost:3000",
  secret: "database-integration-test-only-secret",
  emailAndPassword: { enabled: true, disableSignUp: true },
  user: { additionalFields: {
    locale: { type: "string", required: false },
    theme: { type: "string", required: false },
    timezone: { type: "string", required: false },
  } },
  plugins: [
    organizationPlugin(), admin(), lastLoginMethod({ storeInDatabase: false }), twoFactor(), passkey(),
    apiKey({ references: "organization" }),
    oauthProvider({ loginPage: "/signin", consentPage: "/consent", disableJwtPlugin: true }),
  ],
});

beforeAll(async () => {
  await runMigrations(db);
}, 20_000);

afterAll(() => client.close());

test("initializes an encryption canary once and rejects a changed secret or plaintext", async () => {
  const secret = "original-database-encryption-secret";
  const key = "system.encryptionCanary";
  await Promise.all([verifyEncryptionKey(db, secret), verifyEncryptionKey(db, secret)]);
  const selectCanary = () => db.select().from(platformSettings).where(eq(platformSettings.key, key));
  const canary = await selectCanary();
  expect(canary).toHaveLength(1);
  await expect(verifyEncryptionKey(db, "different-database-encryption-secret")).rejects.toThrow("Restore the previous BETTER_AUTH_SECRET");
  expect(await selectCanary()).toEqual(canary);
  await db.update(platformSettings).set({ value: { encrypted: encryptSecret("unexpected", secret) } }).where(eq(platformSettings.key, key));
  await expect(verifyEncryptionKey(db, secret)).rejects.toThrow("Restore the previous BETTER_AUTH_SECRET");
});

describe("PostgreSQL schema", () => {
  test("outbox positions roll back, survive retention, and cascade with the organization", async () => {
    const organizationId = "cursor-test";
    const event = { organizationId, eventType: "message.received", metadata: {} };
    await db.insert(organization).values({ id: organizationId, name: "Cursors", slug: organizationId });
    await expect(db.transaction(async (tx) => {
      await tx.insert(schema.outboxEvents).values(event);
      throw new Error("abort write");
    })).rejects.toThrow("abort write");
    const rows = await db.insert(schema.outboxEvents).values([event, event]).returning();
    expect(rows.map((row) => row.position)).toEqual([1n, 2n]);
    await db.delete(schema.outboxEvents).where(eq(schema.outboxEvents.id, rows[0]!.id));
    const positions = () => db.select().from(schema.eventPositions).where(eq(schema.eventPositions.organizationId, organizationId));
    expect(await positions()).toEqual([{ organizationId, head: 2n, removedThrough: 1n }]);
    await db.delete(organization).where(eq(organization.id, organizationId));
    expect(await positions()).toHaveLength(0);
  });

  test("matches the installed Better Auth model fields", () => {
    for (const [name, model] of Object.entries(getAuthTables(auth.options))) {
      const table = schema[name as keyof typeof schema];
      expect(table, name).toBeDefined();
      if (!isTable(table)) throw new Error(`Missing Better Auth table: ${name}`);
      expect(Object.keys(getTableColumns(table)).sort()).toEqual(["id", ...Object.keys(model.fields)].sort());
    }
  });

  test("runs migrations repeatedly, preserving generated full-text search and tenant constraints", async () => {
    await runMigrations(db);
    await db.insert(organization).values([
      { id: "mail-org", name: "Mail", slug: "mail" },
      { id: "other-org", name: "Other", slug: "other" },
    ]);
    await db.insert(domains).values({ id: "mail-domain", organizationId: "mail-org", name: "example.test", status: "verified" });
    await db.insert(inboxes).values({ id: "inbox", organizationId: "mail-org", domainId: "mail-domain", email: "inbox@example.test" });
    await expect(db.insert(inboxes).values({
      organizationId: "other-org", domainId: "mail-domain", email: "other@example.test",
    }).execute()).rejects.toThrow();
    await expect(db.insert(threads).values({ organizationId: "other-org", inboxId: "inbox" }).execute()).rejects.toThrow();
    await db.insert(threads).values({ id: "thread", organizationId: "mail-org", inboxId: "inbox" });
    const [message] = await db.insert(messages).values({
      id: "stored-message",
      organizationId: "mail-org",
      inboxId: "inbox",
      threadId: "thread",
      rawStorageKey: "originals/one.eml",
      fromAddress: "sender@example.test",
      textBody: "The phantom software release",
      recipientSearchText: "role@example.test",
      direction: "inbound",
      status: "received",
    }).returning({ searchVector: messages.searchVector });
    expect(message?.searchVector).toContain("'phantom'");
    expect(message?.searchVector).toContain("'role@example.test'");
    const matched = await db.select({ id: messages.id }).from(messages)
      .where(sql`${messages.searchVector} @@ plainto_tsquery('simple', 'phantom release')`);
    expect(matched).toEqual([{ id: "stored-message" }]);
    const [searchDocument] = await db.select().from(messageSearchDocuments)
      .where(eq(messageSearchDocuments.messageId, "stored-message"));
    expect(searchDocument?.searchVector).toContain("'phantom'");
    await db.insert(attachments).values({
      messageId: "stored-message", storageKey: "attachments/one", size: 13, mimeType: "text/plain",
    });
    await db.insert(inboundDedup).values({ inboxId: "inbox", providerMessageKey: "key" });
    await expect(db.insert(inboundDedup).values({ inboxId: "inbox", providerMessageKey: "key" }).execute()).rejects.toThrow();
    await expect(db.insert(platformSettings).values({ key: "S3_BUCKET", value: { encrypted: "test" } }).execute()).rejects.toThrow();
    await expect(db.insert(platformSettings).values({ key: "DATABASE_URL", value: { encrypted: "test" } }).execute()).rejects.toThrow();

    const migrated = await db.execute<{ count: number }>(sql`select count(*)::int as count from drizzle.__drizzle_migrations`);
    expect(migrated.rows[0]?.count).toBe(journal.entries.length);
  });
});

describe("initial administrator", () => {
  test("protects an existing email, creates an owner once, and signs in through Better Auth", async () => {
    await db.delete(organization);
    await db.insert(user).values({ id: "existing-user", name: "Existing user", email: "taken@example.test" });
    expect(await hasPlatformAdmin(db)).toBe(false);
    const evicted = await issueInitialSetupToken(db);
    for (let i = 0; i < 8; i++) await issueInitialSetupToken(db);
    const [first, second] = await Promise.all([issueInitialSetupToken(db), issueInitialSetupToken(db)]);
    if (!first || !second || !evicted) throw new Error("Expected setup tokens from each startup");
    expect(first).not.toBe(second);
    expect(await verifyInitialSetupToken(db, evicted)).toBe(false);
    expect(await verifyInitialSetupToken(db, first)).toBe(true);
    expect(await verifyInitialSetupToken(db, second)).toBe(true);

    const input = { email: "Admin@Example.test", password: "properly long original password", name: "Platform Admin" };
    await expect(createInitialAdmin(db, auth, { ...input, email: "taken@example.test" })).rejects.toMatchObject({ code: "email_taken" });
    await expect(createInitialAdmin(db, auth, { ...input, password: "short" })).rejects.toMatchObject({ code: "invalid_input" });
    const [created, duplicate] = await Promise.allSettled([
      createInitialAdmin(db, auth, input),
      createInitialAdmin(db, auth, input),
    ]);
    if (created.status !== "fulfilled") throw created.reason;
    const initial = created.value;
    expect(initial.organizationId).toBeString();
    expect(duplicate).toMatchObject({ status: "rejected", reason: { code: "already_initialized" } });
    expect(await hasPlatformAdmin(db)).toBe(true);
    const [administrator] = await db.select().from(user).where(eq(user.id, initial.userId));
    expect(administrator?.emailVerified).toBe(true);
    expect(await issueInitialSetupToken(db)).toBeNull();
    expect(await verifyInitialSetupToken(db, first)).toBe(false);
    expect(await verifyInitialSetupToken(db, second)).toBe(false);
    expect(await db.select().from(platformSettings).where(eq(platformSettings.key, "system.setupTokens"))).toEqual([]);
    const [owner] = await db.select().from(member);
    expect(owner).toMatchObject({
      userId: initial.userId, organizationId: initial.organizationId, role: "owner",
    });
    const [credential] = await db.select().from(account);
    expect(credential?.password).toBeString();
    expect(credential?.password).not.toBe(input.password);
    const session = await auth.api.signInEmail({
      body: { email: "admin@example.test", password: input.password },
    });
    expect(session.user).toMatchObject({ id: initial.userId, name: input.name, role: "admin" });
    expect((await db.select().from(user).where(eq(user.id, "existing-user")))[0]?.role).toBe("user");
  });
});

describe("durable job leases", () => {
  test.each(["failure", "expiry"])("closes pending attachment extraction on final %s", async (reason) => {
    const id = `extraction-${reason}`;
    const organizationId = id;
    await db.insert(organization).values({ id, name: id, slug: id });
    await db.insert(domains).values({ id, organizationId, name: `${id}.test`, status: "verified" });
    await db.insert(inboxes).values({ id, organizationId, domainId: id, email: `mail@${id}.test` });
    await db.insert(threads).values({ id, organizationId, inboxId: id });
    await db.insert(messages).values({
      id, organizationId, inboxId: id, threadId: id, rawStorageKey: `${id}.eml`,
      fromAddress: "sender@example.test", direction: "inbound", status: "received",
    });
    await db.insert(attachments).values({ id, messageId: id, storageKey: id, size: 10, mimeType: "text/plain" });
    const status = async () => (await db.select().from(attachments).where(eq(attachments.id, id)))[0]?.extractionStatus;
    const options = { workerId: id, jobTypes: ["mail.extract"], leaseMs: 60_000 };
    await db.insert(backgroundJobs).values({
      id, organizationId, jobType: "mail.extract", payload: { attachmentId: id }, maxAttempts: 2,
    });
    const first = (await claimBackgroundJob(db, options))!;
    const failure = { safeError: "Storage unavailable", retryAt: new Date(0) };
    expect(await failBackgroundJob(db, id, first.lockToken!, failure)).toBe(true);
    expect(await status()).toBe("pending");
    const retry = (await claimBackgroundJob(db, options))!;
    if (reason === "failure") {
      expect(await failBackgroundJob(db, id, retry.lockToken!, failure)).toBe(true);
    } else {
      await db.update(backgroundJobs).set({ leaseExpiresAt: new Date(0) }).where(eq(backgroundJobs.id, id));
      expect(await claimBackgroundJob(db, options)).toBeNull();
    }
    expect(await status()).toBe("failed");
  });

  test("filters job types, fences stale claims, and retries until completion", async () => {
    await db.insert(backgroundJobs).values({ id: "queued-job", jobType: "accept-test", payload: {} });
    expect(await claimBackgroundJob(db, { workerId: "a", jobTypes: [], leaseMs: 10_000 })).toBeNull();
    expect(await claimBackgroundJob(db, { workerId: "a", jobTypes: ["other"], leaseMs: 10_000 })).toBeNull();
    const options = { workerId: "a", jobTypes: ["accept-test"], leaseMs: 10_000 };
    const first = await claimBackgroundJob(db, options);
    expect(first).toMatchObject({ id: "queued-job", attempts: 1 });
    expect(await claimBackgroundJob(db, options)).toBeNull();
    expect(await completeBackgroundJob(db, "queued-job", "incorrect")).toBe(false);
    expect(await failBackgroundJob(db, first!.id, first!.lockToken!, {
      safeError: "Temporary failure", retryAt: new Date(0),
    })).toBe(true);
    const retry = await claimBackgroundJob(db, options);
    expect(retry).toMatchObject({ id: first!.id, attempts: 2, lastError: "Temporary failure" });
    expect(await completeBackgroundJob(db, first!.id, first!.lockToken!)).toBe(false);
    expect(await completeBackgroundJob(db, retry!.id, retry!.lockToken!)).toBe(true);
    expect(await claimBackgroundJob(db, options)).toBeNull();
  });

  test("recovers expired leases and marks exhausted jobs failed", async () => {
    const options = { workerId: "first-worker", jobTypes: ["recover-test"], leaseMs: 10_000 };
    await db.insert(backgroundJobs).values({ id: "lost-lease", jobType: "recover-test", payload: {}, maxAttempts: 2 });
    const first = (await claimBackgroundJob(db, options))!;
    await db.update(backgroundJobs).set({ leaseExpiresAt: new Date(0) }).where(eq(backgroundJobs.id, first.id));
    const recovered = (await claimBackgroundJob(db, { ...options, workerId: "new-worker" }))!;
    expect(recovered).toMatchObject({ id: first.id, attempts: 2, lockedBy: "new-worker" });
    expect(recovered.lockToken).not.toBe(first.lockToken);
    await db.update(backgroundJobs).set({ leaseExpiresAt: new Date(0) }).where(eq(backgroundJobs.id, first.id));
    expect(await completeBackgroundJob(db, recovered.id, recovered.lockToken!)).toBe(false);
    expect(await claimBackgroundJob(db, options)).toBeNull();
    const [exhausted] = await db.select().from(backgroundJobs).where(eq(backgroundJobs.id, first.id));
    expect(exhausted).toMatchObject({ status: "failed", lockToken: null, lastError: "Lease expired on final attempt" });
  });
});
