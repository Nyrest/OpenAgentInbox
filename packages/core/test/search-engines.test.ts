import { expect, test } from "bun:test";
import {
  claimBackgroundJob, completeBackgroundJob, createDbClient, domains, inboxes, member, messages, organization,
  runMigrations, threads, user, type Db,
} from "@openagentinbox/db";
import { sql } from "drizzle-orm";
import { AuthzService } from "../src/authz";
import { SEARCH_INDEX_JOB } from "../src/search-index";
import { SearchService } from "../src/search-service";

const databaseUrl = process.env.TEST_DATABASE_URL;

test.skipIf(!databaseUrl)("real migrations select the available lexical and vector engines", async () => {
  const url = new URL(databaseUrl!);
  const name = "search_test_" + crypto.randomUUID().replaceAll("-", "");
  const admin = createDbClient({ databaseUrl });
  try {
    await admin.db.execute(sql`create database ${sql.identifier(name)}`);
    try {
      url.pathname = "/" + name;
      url.searchParams.delete("database");
      const client = createDbClient({ databaseUrl: url.href });
      try {
        const { rows } = await client.db.execute(sql`select current_database() as name`);
        expect(rows[0]?.name).toBe(name);
        await checkSearch(client.db);
      } finally {
        await client.close();
      }
    } finally {
      await admin.db.execute(sql`drop database ${sql.identifier(name)}`);
    }
  } finally {
    await admin.close();
  }
}, 90_000);

async function checkSearch(db: Db) {
  const { rows } = await db.execute(sql`select name from pg_available_extensions where name in ('pg_search', 'vector')`);
  const available = new Set(rows.map(row => row.name));
  await runMigrations(db);
  const actor = { credential: "session" as const, userId: "owner", scopes: [] };
  await db.insert(user).values({ id: actor.userId, name: "Owner", email: "owner@example.org", role: "admin" });
  await db.insert(organization).values({ id: "org", name: "Search", slug: "search" });
  await db.insert(member).values({ id: "member", userId: actor.userId, organizationId: "org", role: "owner" });
  await db.insert(domains).values({ id: "domain", organizationId: "org", name: "example.org", status: "verified" });
  await db.insert(inboxes).values({ id: "inbox", organizationId: "org", domainId: "domain", email: "search@example.org" });
  await db.insert(threads).values({ id: "thread", organizationId: "org", inboxId: "inbox" });
  const source = {
    organizationId: "org", inboxId: "inbox", threadId: "thread", fromAddress: "sender@example.org",
    direction: "inbound" as const, status: "received" as const, messageAt: new Date(),
  };
  await db.insert(messages).values([
    { ...source, id: "a", rawStorageKey: "raw-a", subject: "quartz quartz quartz quartz" },
    { ...source, id: "b", rawStorageKey: "raw-b", subject: "quartz and other minerals" },
    { ...source, id: "c", rawStorageKey: "raw-c", subject: "semantic target" },
  ]);
  const authz = new AuthzService(db, {
    verifySession: async () => null, verifyApiKey: async () => null, verifyOAuthToken: async () => null,
  });
  const search = new SearchService(db, authz, {
    encryptionKey: "search-provider-encryption-passphrase",
    resolveHostname: async () => [{ address: "8.8.8.8", family: 4 }],
    request: async (_, input) => {
      const texts: string[] = JSON.parse(input.body!).input;
      return Response.json({ data: texts.map((text, index) => ({
        index, embedding: /semantic target|concept query/i.test(text) ? [1, 0, 0] : [0, 1, 0],
      })) });
    },
  });
  const lexical = await search.search(actor, { query: "quartz" });
  const engine = available.has("pg_search") ? "bm25" : "postgres";
  expect(lexical).toMatchObject({ mode: "lexical", engine });
  expect(lexical.items.map(item => item.id)).toEqual(["a", "b"]);
  expect(lexical.items[0]!.score).toBeGreaterThan(lexical.items[1]!.score);

  const grouped = await search.searchThreads(actor, { query: "quartz" });
  expect(grouped).toMatchObject({ mode: "lexical", engine, nextCursor: null });
  expect(grouped.items.map(item => [item.thread.id, item.messageId])).toEqual([["thread", "a"]]);

  if (!available.has("vector")) return;
  await search.saveAIProvider(actor, {
    kind: "embedding", driver: "openai-compatible", endpoint: "https://models.example.org/v1/embeddings",
    apiKey: "embedding-test-secret", model: "fixture-embedding", dimensions: 3,
  });
  expect(await search.enqueueIndexBackfill()).toBe(3);
  for (let i = 0; i < 3; i++) {
    const job = await claimBackgroundJob(db, { workerId: "search-worker", jobTypes: [SEARCH_INDEX_JOB], leaseMs: 60_000 });
    if (!job?.lockToken) throw new Error("Missing search index job");
    expect(await search.processIndexJob(job)).toEqual({});
    expect(await completeBackgroundJob(db, job.id, job.lockToken)).toBe(true);
  }
  const hybrid = await search.search(actor, { query: "concept query", enhanced_search: true });
  expect(hybrid).toMatchObject({ mode: "hybrid", engine, vectorEngine: "pgvector" });
  expect(hybrid.items[0]?.id).toBe("c");
  const hybridThreads = await search.searchThreads(actor, { query: "concept query", enhanced_search: true });
  expect(hybridThreads).toMatchObject({ mode: "hybrid", engine, vectorEngine: "pgvector" });
  expect(hybridThreads.items.map(item => [item.thread.id, item.messageId])).toEqual([["thread", "c"]]);
}
