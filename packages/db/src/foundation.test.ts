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
  account, attachments, backgroundJobs, bootstrapInitialAdmin, claimBackgroundJob,
  completeBackgroundJob, createDbClient, domains, failBackgroundJob, inboxes, inboundDedup, member,
  messages, messageSearchDocuments, organization, platformSettings, runMigrations, schema, threads, user,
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

describe("PostgreSQL schema", () => {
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
    await expect(bootstrapInitialAdmin(db, auth, {
      ADMIN_EMAIL: "taken@example.test", ADMIN_PASSWORD: "properly long original password",
    })).rejects.toThrow("already assigned");
    const env = { ADMIN_EMAIL: "Admin@Example.test", ADMIN_PASSWORD: "properly long original password", ADMIN_NAME: "Platform Admin" };
    const concurrent = await Promise.all([
      bootstrapInitialAdmin(db, auth, env),
      bootstrapInitialAdmin(db, auth, env),
    ]);
    const initial = concurrent.find((result) => result.created);
    if (!initial) throw new Error("Initial administrator was not created");
    expect(concurrent.filter((result) => result.created)).toHaveLength(1);
    expect(initial.organizationId).toBeString();
    expect(concurrent.map((result) => result.userId)).toEqual([initial.userId, initial.userId]);

    const next = await bootstrapInitialAdmin(db, auth, {
      ADMIN_EMAIL: "different@example.test", ADMIN_PASSWORD: "changed password", ADMIN_NAME: "Other",
    });
    expect(next).toEqual({ ...initial, created: false });
    const [owner] = await db.select().from(member);
    expect(owner).toMatchObject({
      userId: initial.userId, organizationId: initial.organizationId, role: "owner",
    });
    const [credential] = await db.select().from(account);
    expect(credential?.password).toBeString();
    expect(credential?.password).not.toBe(env.ADMIN_PASSWORD);
    const session = await auth.api.signInEmail({
      body: { email: "admin@example.test", password: env.ADMIN_PASSWORD },
    });
    expect(session.user).toMatchObject({ id: initial.userId, name: env.ADMIN_NAME, role: "admin" });
    expect((await db.select().from(user).where(eq(user.id, "existing-user")))[0]?.role).toBe("user");
  });
});

describe("durable job leases", () => {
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
