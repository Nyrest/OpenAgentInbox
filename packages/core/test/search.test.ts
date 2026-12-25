import { PGlite } from "@electric-sql/pglite";
import {
  aiProviderConfigs, attachments, backgroundJobs, claimBackgroundJob, completeBackgroundJob, createDbClient, domains, inboxes, member, messageEmbeddings,
  messageRecipients, messages, messageSearchDocuments, organization, runMigrations, threads, user,
} from "@openagentinbox/db";
import { ForbiddenError, SsrfBlockedError, ValidationError, type ActorContext } from "@openagentinbox/shared";
import type { PinnedHttpOptions } from "@openagentinbox/shared/pinned-http";
import { MemoryStreamingStorage } from "@openagentinbox/storage";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { AuthzService } from "../src/authz";
import { SEARCH_INDEX_JOB } from "../src/search-index";
import { MessageService } from "../src/message-service";
import { SearchService } from "../src/search-service";

const connection = createDbClient({ pglite: new PGlite() });
const { db } = connection;
const authz = new AuthzService(db, {
  verifySession: async () => null, verifyApiKey: async () => null, verifyOAuthToken: async () => null,
});
const admin: ActorContext = { credential: "session", userId: "search-admin", scopes: [] };
const owner: ActorContext = { credential: "session", userId: "search-owner", scopes: [] };
const outsider: ActorContext = { credential: "session", userId: "search-outsider", scopes: [] };
const requests: Array<{ endpoint: string; authorization: string | undefined; payload: Record<string, unknown> }> = [];
const options = {
  encryptionKey: "search-provider-encryption-passphrase",
  resolveHostname: async () => [{ address: "8.8.8.8", family: 4 }],
  request: async (url: string | URL, input: PinnedHttpOptions) => {
    const endpoint = String(url);
    const payload = JSON.parse(input.body ?? "{}") as Record<string, unknown>;
    requests.push({ endpoint, authorization: input.headers?.Authorization, payload });
    if (endpoint.endsWith("/rerank")) {
      const documents = payload.documents as string[];
      return Response.json({
        results: documents.map((document, index) => ({ index, relevance_score: document.includes("rerankwinner") ? 1 : 0.1 })),
      });
    }
    const texts = payload.input as string[];
    return Response.json({
      data: texts.map((text, index) => ({
        index, embedding: Array.from({ length: Number(payload.dimensions) },
          (_, position) => position === (/semantic target|concept query|rerankwinner/i.test(text) ? 0 : 1) ? 1 : 0),
      })).reverse(),
    });
  },
};
const search = new SearchService(db, authz, options);
const embedding = {
  kind: "embedding", driver: "openai-compatible", endpoint: "https://models.example.org/v1/embeddings",
  apiKey: "embedding-test-secret", model: "fixture-embedding", dimensions: 3,
} as const;

beforeAll(async () => {
  await runMigrations(db);
  await db.insert(user).values([
    { id: admin.userId!, name: "Administrator", email: "search-admin@example.org", role: "admin" },
    { id: owner.userId!, name: "Owner", email: "search-owner@example.org" },
    { id: outsider.userId!, name: "Outsider", email: "search-outsider@example.org" },
  ]);
  await db.insert(organization).values([
    { id: "search-org", name: "Search Tenant", slug: "search-tenant" },
    { id: "private-org", name: "Private Tenant", slug: "private-tenant" },
  ]);
  await db.insert(member).values([
    { id: "search-owner-member", organizationId: "search-org", userId: owner.userId!, role: "owner" },
    { id: "search-outsider-member", organizationId: "private-org", userId: outsider.userId!, role: "owner" },
  ]);
  await db.insert(domains).values([
    { id: "search-domain", organizationId: "search-org", name: "example.org", status: "verified" },
    { id: "private-domain", organizationId: "private-org", name: "private.example.org", status: "verified" },
  ]);
  await db.insert(inboxes).values([
    { id: "search-inbox", organizationId: "search-org", domainId: "search-domain", email: "search@example.org" },
    { id: "private-inbox", organizationId: "private-org", domainId: "private-domain", email: "private@private.example.org" },
  ]);
  await db.insert(threads).values([
    { id: "search-thread", organizationId: "search-org", inboxId: "search-inbox" },
    { id: "second-thread", organizationId: "search-org", inboxId: "search-inbox" },
    { id: "private-thread", organizationId: "private-org", inboxId: "private-inbox" },
  ]);
  const date = new Date("2026-01-01T00:00:00Z");
  const source = {
    organizationId: "search-org", inboxId: "search-inbox", threadId: "search-thread",
    fromAddress: "senderneedle@example.org", fromName: "AuthorNeedle", messageAt: date,
    direction: "inbound" as const, status: "received" as const,
  };
  await db.insert(messages).values([
    { ...source, id: "message-one", rawStorageKey: "raw-one", subject: "SubjectNeedle commonword",
      textBody: "PlainNeedle semantic target", htmlBody: "<p>RenderedNeedle</p><script>ScriptNeedle()</script>" },
    { ...source, id: "message-two", rawStorageKey: "raw-two", subject: "Commonword rerankwinner",
      textBody: "A separate message about semantic target" },
    { ...source, id: "message-three", threadId: "second-thread", rawStorageKey: "raw-three", subject: "Another topic" },
    { ...source, organizationId: "private-org", inboxId: "private-inbox", threadId: "private-thread",
      id: "message-private", rawStorageKey: "raw-private", subject: "Commonword PrivateMarker",
      textBody: "PrivateMarker semantic target" },
  ]);
  await db.insert(messageRecipients).values({
    messageId: "message-one", kind: "to", email: "recipientneedle@example.org", name: "NamedRecipientNeedle",
  });
  await db.insert(attachments).values({
    id: "search-attachment", messageId: "message-one", storageKey: "object-one", mimeType: "application/pdf",
    filename: "FilenameNeedle.pdf", extractedText: "ExtractedNeedle", extractionStatus: "completed", size: 32,
  });
}, 30_000);

afterAll(async () => connection.close());

async function finishIndexing(service = search) {
  let processed = 0;
  for (let job = await claim(); job; job = await claim()) {
    expect(await service.processIndexJob(job)).toEqual({});
    expect(await completeBackgroundJob(db, job.id, job.lockToken!)).toBe(true);
    processed++;
  }
  return processed;
}

const claim = () => claimBackgroundJob(db, { workerId: "search-worker", jobTypes: [SEARCH_INDEX_JOB], leaseMs: 60_000 });

test("baseline searches all mail fields with Postgres without touching an AI provider", async () => {
  for (const query of [
    "senderneedle@example.org", "AuthorNeedle", "SubjectNeedle", "PlainNeedle", "RenderedNeedle",
    "recipientneedle@example.org", "NamedRecipientNeedle", "FilenameNeedle.pdf", "ExtractedNeedle",
  ]) {
    const page = await search.search(owner, { query });
    expect(page.engine).toBe("postgres");
    expect(page.mode).toBe("lexical");
    expect(page.items.map(({ id }) => id)).toContain("message-one");
  }
  expect((await search.search(owner, { query: "ScriptNeedle" })).items).toEqual([]);
  const legacy = new MessageService(db, authz, new MemoryStreamingStorage());
  expect((await legacy.listMessages(owner, { search: "ExtractedNeedle" })).items.map(({ id }) => id)).toEqual(["message-one"]);
  expect((await search.search(owner, { query: "PrivateMarker" })).items).toEqual([]);
  expect((await search.search(outsider, { query: "PrivateMarker" })).items.map(({ id }) => id)).toEqual(["message-private"]);
  await expect(search.search(outsider, { query: "commonword", inboxId: "search-inbox" })).rejects.toBeInstanceOf(ForbiddenError);
  const first = await search.search(owner, { query: "commonword", limit: 1 });
  expect(first.nextCursor).toBeString();
  const second = await search.search(owner, { query: "commonword", cursor: first.nextCursor!, limit: 1 });
  expect(second.items).toHaveLength(1);
  expect(first.items[0]?.id).not.toBe(second.items[0]?.id);
  await expect(search.search(owner, { query: "unrelated", cursor: first.nextCursor! })).rejects.toBeInstanceOf(ValidationError);
  const enhanced = await search.search(owner, { query: "commonword", enhanced_search: true });
  expect(enhanced.degradedReason).toBe("embedding_not_configured");
  expect(enhanced.enhancedSearchAvailable).toBe(false);
  expect(requests).toHaveLength(0);
});

const reader: ActorContext = { credential: "apiKey", organizationId: "search-org", userId: null, scopes: ["messages:read"] };

test("extracted text in message details and snippets requires attachment access", async () => {
  const mail = new MessageService(db, authz, new MemoryStreamingStorage());
  const locator = { inboxId: "search-inbox", messageId: "message-one" };
  const query = { query: "ExtractedNeedle" };
  for (const actor of [reader, { ...owner, credential: "oauth" as const, scopes: reader.scopes }]) {
    const message = await mail.getMessage(actor, locator);
    expect(message.attachments[0]).toMatchObject({ filename: "FilenameNeedle.pdf", extractedText: null });
    const page = await search.search(actor, query);
    expect(page.items[0]?.snippet).toContain("PlainNeedle");
    expect(JSON.stringify(page)).not.toContain("ExtractedNeedle");
    expect(JSON.stringify(await mail.getThread(actor, { inboxId: locator.inboxId, threadId: message.threadId })))
      .not.toContain("ExtractedNeedle");
  }
  const full: ActorContext = { ...reader, scopes: ["messages:read", "attachments:read"] };
  for (const actor of [owner, full]) {
    expect((await mail.getMessage(actor, locator)).attachments[0]?.extractedText).toBe("ExtractedNeedle");
    expect((await search.search(actor, query)).items[0]?.snippet).toContain("ExtractedNeedle");
  }
});

test("thread search selects the best authorized hit before cursor pagination", async () => {
  const input = { query: "senderneedle@example.org", limit: 1, enhanced_search: true };
  const first = await search.searchThreads(reader, input);
  expect(first).toMatchObject({
    mode: "lexical", engine: "postgres", degradedReason: "embedding_not_configured",
    items: [{ thread: { id: "search-thread" }, messageId: "message-two", score: expect.any(Number) }],
  });
  expect(first.nextCursor).toBeString();
  const next = { ...input, cursor: first.nextCursor! };
  expect(await search.searchThreads(reader, next)).toMatchObject({
    items: [{ thread: { id: "second-thread" }, messageId: "message-three" }], nextCursor: null,
  });
  await expect(search.search(reader, next)).rejects.toBeInstanceOf(ValidationError);
  await expect(search.searchThreads(reader, { ...next, query: "other" })).rejects.toBeInstanceOf(ValidationError);
  await expect(search.searchThreads({ ...reader, scopes: [] }, input)).rejects.toBeInstanceOf(ForbiddenError);
  const extracted = await search.searchThreads(reader, { query: "ExtractedNeedle" });
  expect(extracted.items[0]?.snippet).toContain("PlainNeedle");
  expect(JSON.stringify(extracted)).not.toContain("ExtractedNeedle");
});

test("platform settings encrypt credentials and block unsafe model destinations before transmission", async () => {
  await expect(search.saveAIProvider(owner, embedding)).rejects.toBeInstanceOf(ForbiddenError);
  await expect(search.getStatus(owner)).rejects.toBeInstanceOf(ForbiddenError);
  await expect(search.saveAIProvider(admin, { ...embedding, endpoint: "https://127.0.0.1/v1/embeddings" }))
    .rejects.toBeInstanceOf(SsrfBlockedError);
  const network = new SearchService(db, authz, {
    encryptionKey: options.encryptionKey,
    resolveHostname: async () => [{ address: "169.254.169.254", family: 4 }],
  });
  await expect(network.testAIProvider(admin, embedding)).rejects.toBeInstanceOf(SsrfBlockedError);
  expect(requests).toHaveLength(0);
  const saved = await search.saveAIProvider(admin, embedding);
  expect(saved.hasApiKey).toBe(true);
  expect(JSON.stringify(saved)).not.toContain(embedding.apiKey);
  const [row] = await db.select().from(aiProviderConfigs).where(eq(aiProviderConfigs.id, saved.id));
  expect(JSON.stringify(row)).not.toContain(embedding.apiKey);
  expect((await search.listAIProviders(admin)).map(({ id }) => id)).toEqual([saved.id]);
  expect(await search.testAIProvider(admin, { ...embedding, apiKey: undefined })).toEqual({ status: "passed", dimensions: 3 });
  expect(requests.at(-1)?.authorization).toBe(`Bearer ${embedding.apiKey}`);
  expect(await search.testAIProvider(admin, {
    ...embedding, endpoint: "https://other-models.example.org/v1/embeddings", apiKey: undefined,
  })).toEqual({ status: "passed", dimensions: 3 });
  expect(requests.at(-1)?.authorization).toBeUndefined();
  const beforeLexical = requests.length;
  expect(await search.search(owner, { query: "commonword" })).toMatchObject({ mode: "lexical", enhancedSearchAvailable: true });
  expect(requests).toHaveLength(beforeLexical);
});

test("backfills once, runs hybrid fallback and reranks only authorized candidate documents", async () => {
  const prior = requests.length;
  expect((await search.getStatus(admin))).toMatchObject({
    status: "indexing", embeddingConfigured: true, indexed: 0, pending: 4, vectorEngine: "cosine", engine: "postgres",
  });
  expect((await search.search(owner, { query: "concept query", enhanced_search: true })).degradedReason).toBe("index_not_ready");
  expect(requests).toHaveLength(prior);
  expect(await search.enqueueIndexBackfill()).toBe(4);
  expect(await search.enqueueIndexBackfill()).toBe(0);
  expect(await finishIndexing()).toBe(4);
  expect(await search.enqueueIndexBackfill()).toBe(0);
  expect((await search.getStatus(admin))).toMatchObject({ status: "ready", indexed: 4, pending: 0 });
  const vectorOnly = await search.search(owner, { query: "concept query", enhanced_search: true });
  expect(vectorOnly.mode).toBe("hybrid");
  expect(vectorOnly.vectorEngine).toBe("cosine");
  expect(vectorOnly.items.map(({ id }) => id)).not.toContain("message-private");
  const filtered = await search.searchInboxMessages(owner, { folder: "inbox", query: "concept query", criteria: { hasAttachments: true } });
  expect(filtered.mode).toBe("hybrid");
  expect(filtered.items.map(({ id }) => id)).toEqual(["message-one"]);
  const apiKey: ActorContext = {
    credential: "apiKey", userId: null, organizationId: "search-org", inboxIds: [], scopes: ["messages:read"],
  };
  expect((await search.search(apiKey, { query: "concept query", enhanced_search: true })).items).toEqual([]);
  const reranker = await search.saveAIProvider(admin, {
    kind: "reranker", driver: "jina", endpoint: "https://models.example.org/v1/rerank",
    apiKey: "reranker-test-secret", model: "fixture-reranker",
  });
  expect(JSON.stringify(reranker)).not.toContain("reranker-test-secret");
  const reranked = await search.search(owner, { query: "commonword", enhanced_search: true });
  expect(reranked.rerankerApplied).toBe(true);
  expect(reranked.items[0]?.id).toBe("message-two");
  const rerankRequest = requests.findLast(({ endpoint }) => endpoint.endsWith("/rerank"));
  expect(JSON.stringify(rerankRequest?.payload)).not.toContain("PrivateMarker");
  const firstPage = await search.search(owner, { query: "commonword", enhanced_search: true, limit: 1 });
  expect(firstPage.nextCursor).toBeString();
  const nextPage = await search.search(owner, {
    query: "commonword", enhanced_search: true, limit: 1, cursor: firstPage.nextCursor!,
  });
  expect(nextPage.items[0]?.id).toBeDefined();
  expect(nextPage.items[0]?.id).not.toBe(firstPage.items[0]?.id);
  const input = { query: "ExtractedNeedle", enhanced_search: true, limit: 1 };
  const firstThread = await search.searchThreads(reader, input);
  expect(firstThread).toMatchObject({
    mode: "hybrid", rerankerApplied: true, items: [{ thread: { id: "search-thread" }, messageId: "message-one" }],
  });
  expect(firstThread.items[0]?.snippet).not.toContain("ExtractedNeedle");
  expect(firstThread.nextCursor).toBeString();
  expect(await search.searchThreads(reader, { ...input, cursor: firstThread.nextCursor! })).toMatchObject({
    items: [{ thread: { id: "second-thread" } }], nextCursor: null,
  });
  await search.removeAIProvider(admin, reranker.id);
});

test("updates the lexical projection and enqueues fresh embedding work when extracted text changes", async () => {
  const [previous] = await db.select().from(messageSearchDocuments).where(eq(messageSearchDocuments.messageId, "message-one"));
  await db.update(attachments).set({ extractedText: "FreshExtractionNeedle" }).where(eq(attachments.id, "search-attachment"));
  const lexical = await search.search(owner, { query: "FreshExtractionNeedle" });
  expect(lexical.items.map(({ id }) => id)).toEqual(["message-one"]);
  expect((await search.search(owner, { query: "ExtractedNeedle" })).items).toEqual([]);
  expect((await search.getStatus(admin)).indexed).toBe(3);
  expect(await finishIndexing()).toBe(1);
  const [indexed] = await db.select().from(messageEmbeddings).where(eq(messageEmbeddings.messageId, "message-one"));
  expect(indexed?.sourceRevision).toBeGreaterThan(previous!.revision);
  expect((await search.getStatus(admin)).indexed).toBe(4);
  const reindex = await search.reindex(admin);
  expect(reindex.queued).toBe(4);
  expect((await search.getStatus(admin)).indexed).toBe(0);
});


test("rebuilds the index after saving a different embedding model", async () => {
  expect(await finishIndexing()).toBe(4);
  const [previous] = await search.listAIProviders(admin);
  expect(previous?.model).toBe(embedding.model);

  const replacement = {
    ...embedding, endpoint: "https://new-models.example.org/v1/embeddings",
    model: "replacement-embedding", dimensions: 4, apiKey: "replacement-embedding-secret",
  };
  const saved = await search.saveAIProvider(admin, replacement);
  expect(saved.id).not.toBe(previous?.id);
  expect(saved).toMatchObject({ model: replacement.model, dimensions: 4, hasApiKey: true });
  expect(JSON.stringify(saved)).not.toContain(replacement.apiKey);

  expect(await search.getStatus(admin)).toMatchObject({ indexed: 0, pending: 4, failed: 0 });
  expect(await search.search(owner, { query: "concept query", enhanced_search: true })).toMatchObject({
    mode: "lexical", enhancedSearchAvailable: true, degradedReason: "index_not_ready",
  });
  expect(await search.enqueueIndexBackfill()).toBe(4);
  expect(await finishIndexing()).toBe(4);
  expect(await search.getStatus(admin)).toMatchObject({ indexed: 4, pending: 0 });
  expect(await search.search(owner, { query: "concept query", enhanced_search: true })).toMatchObject({
    mode: "hybrid", enhancedSearchAvailable: true, vectorEngine: "cosine",
  });
  expect(requests.at(-1)).toMatchObject({
    endpoint: replacement.endpoint, authorization: "Bearer replacement-embedding-secret",
    payload: { model: replacement.model, dimensions: 4 },
  });
});

test("hybrid cursors cover all results beyond the old candidate ceiling and reranked prefix", async () => {
  const ids = Array.from({ length: 213 }, (_, index) => `hybrid-page-${String(index).padStart(3, "0")}`);
  await db.insert(inboxes).values({
    id: "hybrid-page", organizationId: "search-org", domainId: "search-domain", email: "hybrid-page@example.org",
  });
  await db.insert(threads).values({ id: "hybrid-page", inboxId: "hybrid-page", organizationId: "search-org" });
  await db.insert(messages).values(ids.map((id, index) => ({
    id, inboxId: "hybrid-page", organizationId: "search-org", threadId: "hybrid-page",
    fromAddress: "sender@example.org", direction: "inbound" as const, status: "received" as const,
    messageAt: new Date("2026-03-01T00:00:00Z"), rawStorageKey: id,
    subject: index === 0 ? "Semantic only" : "paginationmarker",
  })));
  const config = await search.saveAIProvider(admin, embedding);
  await db.execute(sql`
    insert into message_embeddings (id, message_id, ai_provider_config_id, model, source_revision, embedding)
    select gen_random_uuid()::text, d.message_id, ${config.id}, ${config.model}, d.revision, array[0,1,0]::real[]
    from message_search_documents d where d.message_id like 'hybrid-page-%' and d.message_id < 'hybrid-page-208'
  `);
  const reranker = await search.saveAIProvider(admin, {
    kind: "reranker", driver: "jina", endpoint: "https://models.example.org/v1/rerank", model: "paging-reranker",
  });
  try {
    const found: string[] = [];
    let cursor: string | null = null;
    for (let request = 0; request < 10; request++) {
      const page: Awaited<ReturnType<typeof search.search>> = await search.search(owner, {
        inboxId: "hybrid-page", query: "paginationmarker", enhanced_search: true, limit: 23, cursor: cursor ?? undefined,
      });
      expect(page.mode).toBe("hybrid");
      expect(page.rerankerApplied).toBe(true);
      found.push(...page.items.map(({ id }) => id));
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    expect(cursor).toBeNull();
    expect(found.sort()).toEqual(ids);
  } finally {
    await search.removeAIProvider(admin, reranker.id);
  }
});

test("AI model settings discover, test and save presets without accepting a destination override", async () => {
  const calls: { endpoint: string; authorization?: string; method: string }[] = [];
  const service = new SearchService(db, authz, {
    ...options,
    request: async (url, request) => {
      calls.push({ endpoint: String(url), authorization: request.headers?.Authorization, method: request.method });
      return request.method === "GET" ? Response.json({ data: [{ id: "openai/text-embedding-3-small" }] })
        : Response.json({ data: [{ index: 0, embedding: [0, 1, 0] }] });
    },
  });
  const selection = {
    kind: "embedding", provider: "openrouter", model: "openai/text-embedding-3-small",
    baseUrl: "https://different.example.org/v1", apiKey: "openrouter-test-secret",
  } as const;
  await expect(service.discoverAIModels(owner, selection)).rejects.toBeInstanceOf(ForbiddenError);
  await expect(service.testAIModel(owner, selection)).rejects.toBeInstanceOf(ForbiddenError);
  await expect(service.saveAIModel(owner, selection)).rejects.toBeInstanceOf(ForbiddenError);
  expect(calls).toHaveLength(0);

  const { model: _model, ...catalog } = selection;
  expect(await service.discoverAIModels(admin, catalog)).toEqual([{ id: selection.model }]);
  expect(await service.testAIModel(admin, selection)).toEqual({ status: "passed", dimensions: 3 });
  expect(calls).toEqual([
    { endpoint: "https://openrouter.ai/api/v1/embeddings/models", method: "GET", authorization: undefined },
    { endpoint: "https://openrouter.ai/api/v1/embeddings", method: "POST", authorization: `Bearer ${selection.apiKey}` },
  ]);

  const saved = await service.saveAIModel(admin, selection);
  expect(saved).toMatchObject({ driver: "openrouter", endpoint: "https://openrouter.ai/api/v1/embeddings", dimensions: 3, hasApiKey: true });
  expect(JSON.stringify(saved)).not.toContain(selection.apiKey);
  expect(await service.testAIModel(admin, { ...selection, dimensions: 3, apiKey: undefined }))
    .toEqual({ status: "passed", dimensions: 3 });
  expect(calls.at(-1)?.authorization).toBe(`Bearer ${selection.apiKey}`);
  await service.removeAIProvider(admin, saved.id);
});

test("decision settings use encrypted bound keys, default model, synthetic test, and mapped errors", async () => {
  const calls: { endpoint: string; auth?: string; body?: string }[] = [];
  const service = new SearchService(db, authz, { ...options, request: async (url, request) => {
    calls.push({ endpoint: String(url), auth: request.headers?.Authorization, body: request.body });
    if (!request.headers?.Authorization) return new Response(null, { status: 401 });
    if (request.method === "GET") return Response.json({ data: [{ id: "gpt-6-luna" }] });
    if (request.headers?.Authorization !== "Bearer fixture") return new Response(null, { status: 429 });
    return Response.json({ answers: [{ name: "newsletter", probability: 0.93 }] });
  } });
  const catalog = { kind: "decision", provider: "openai" } as const;
  await expect(service.saveAIModel(owner, { ...catalog, apiKey: "fixture" })).rejects.toBeInstanceOf(ForbiddenError);
  const saved = await service.saveAIModel(admin, { ...catalog, baseUrl: "", apiKey: "fixture" });
  expect(saved).toMatchObject({ model: "gpt-6-luna", endpoint: null, hasApiKey: true });
  expect(JSON.stringify(await service.listAIProviders(admin))).not.toContain("fixture");
  expect(await service.discoverAIModels(admin, catalog)).toEqual({ models: ["gpt-6-luna"], needsKey: false });
  expect(await service.discoverAIModels(admin, { ...catalog, baseUrl: "https://other.example.com" })).toEqual({ models: [], needsKey: true });
  expect(calls.at(-1)?.auth).toBeUndefined();
  expect(await service.testAIModel(admin, catalog)).toMatchObject({ ok: true, probability: 0.93, latencyMs: expect.any(Number) });
  expect(calls.at(-1)?.body).toContain("Is this email a newsletter?");
  expect(await service.testAIModel(admin, { ...catalog, apiKey: "wrong" })).toMatchObject({ ok: false, error: "rate_limited" });
  expect(await service.testAIModel(admin, { ...catalog, provider: "gemini" })).toMatchObject({ ok: false, error: "auth" });
  await service.removeAIProvider(admin, saved.id);
});

test("Custom model discovery reuses a saved API key only at its configured destination", async () => {
  const calls: { endpoint: string; authorization?: string }[] = [];
  const service = new SearchService(db, authz, {
    ...options,
    request: async (url, request) => {
      calls.push({ endpoint: String(url), authorization: request.headers?.Authorization });
      return Response.json({ data: [{ id: "fixture-embedding" }] });
    },
  });
  const saved = await service.saveAIProvider(admin, embedding);
  const catalog = { kind: "embedding", provider: "custom", baseUrl: saved.endpoint! } as const;
  await service.discoverAIModels(admin, catalog);
  await service.discoverAIModels(admin, { ...catalog, baseUrl: "https://different.example.org/v1" });
  expect(calls).toEqual([
    { endpoint: "https://models.example.org/v1/models", authorization: `Bearer ${embedding.apiKey}` },
    { endpoint: "https://different.example.org/v1/models", authorization: undefined },
  ]);
  await service.removeAIProvider(admin, saved.id);
});

test("native reranker presets retain existing Cohere and Jina configurations and keys", async () => {
  for (const { provider, endpoint } of [
    { provider: "cohere", endpoint: "https://api.cohere.com/v2/rerank" },
    { provider: "jina", endpoint: "https://api.jina.ai/v1/rerank" },
  ] as const) {
    const saved = await search.saveAIProvider(admin, {
      kind: "reranker", driver: provider, endpoint, model: "existing-model", apiKey: "existing-key",
    });
    const selection = { kind: "reranker", provider, model: saved.model } as const;
    expect(await search.testAIModel(admin, selection)).toEqual({ status: "passed" });
    expect(requests.at(-1)).toMatchObject({ endpoint, authorization: "Bearer existing-key" });
    expect(await search.saveAIModel(admin, selection)).toMatchObject({ id: saved.id, hasApiKey: true });
    await search.removeAIProvider(admin, saved.id);
  }
});
