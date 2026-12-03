import { createHash } from "node:crypto";
import {
  backgroundJobs, inboxes, messageEmbeddings, messageLabels, messageSearchDocuments, messages, type Db,
} from "@openagentinbox/db";
import { ValidationError, type ActorContext } from "@openagentinbox/shared";
import { and, asc, desc, eq, exists, gt, inArray, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import { AIProviderSettings, type SearchServiceOptions } from "./ai-search-provider";
import type { AuthzService } from "./authz";
import { visibleInboxPredicate } from "./inbox-service";
import { enqueueSearchBackfill, processSearchIndex, SEARCH_INDEX_JOB } from "./search-index";
import { parseSearchInput, searchQuerySchema, searchResultSchema, type AIProviderInput, type SearchInput, type SearchResult } from "./search-input";

type Query = z.output<typeof searchQuerySchema>;
type SearchHit = SearchResult["items"][number];
type Engine = SearchResult["engine"];
type DegradedReason = SearchResult["degradedReason"];
type Job = typeof backgroundJobs.$inferSelect;
type ScoredId = { id: string; score: number };
const candidateLimit = 200;
const rerankLimit = 24;
const cosineBatchSize = 256;
const cursorSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("lexical"), query: z.string(), engine: searchResultSchema.shape.engine,
    score: z.number(), at: z.iso.datetime(), id: z.string(),
    reason: searchResultSchema.shape.degradedReason,
  }),
  z.object({ mode: z.literal("hybrid"), query: z.string(), model: z.string(), ranking: z.string(), id: z.string() }),
]);
type SearchCursor = z.infer<typeof cursorSchema>;
type LexicalCursor = Extract<SearchCursor, { mode: "lexical" }>;

const summary = {
  id: messages.id, inboxId: messages.inboxId, organizationId: messages.organizationId, threadId: messages.threadId,
  subject: messages.subject, fromAddress: messages.fromAddress, fromName: messages.fromName, direction: messages.direction,
  messageAt: messages.messageAt, createdAt: messages.createdAt,
};

function encodeCursor(cursor: SearchCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeCursor(encoded: string | undefined, query: string) {
  if (!encoded) return undefined;
  try {
    const cursor = cursorSchema.parse(JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")));
    if (cursor.query === query) return cursor;
  } catch {
    // A malformed token is treated like a cursor from a different search.
  }
  throw new ValidationError("Search cursor does not match this query");
}

function hashQuery(query: Query): string {
  const { cursor: _cursor, limit: _limit, ...filters } = query;
  return createHash("sha256").update(JSON.stringify(filters)).digest("base64url");
}

function dto(row: Omit<SearchHit, "messageAt" | "createdAt"> & { messageAt: Date; createdAt: Date }): SearchHit {
  return { ...row, messageAt: row.messageAt.toISOString(), createdAt: row.createdAt.toISOString() };
}

function capabilityError(error: unknown): boolean {
  if (typeof error !== "object" || !error) return false;
  if ("code" in error && ["0A000", "42703", "42704", "42883"].includes(String(error.code))) return true;
  return "cause" in error && error.cause !== error && capabilityError(error.cause);
}

/** Reciprocal-rank fusion makes lexical and vector ranks comparable without mixing their raw scores. */
export function reciprocalRankFusion(...rankedLists: readonly ScoredId[][]): ScoredId[] {
  const fused = new Map<string, number>();
  for (const list of rankedLists) {
    const seen = new Set<string>();
    for (const [index, { id }] of list.entries()) {
      if (seen.has(id)) continue;
      seen.add(id);
      fused.set(id, (fused.get(id) ?? 0) + 1 / (60 + index + 1));
    }
  }
  return [...fused].map(([id, score]) => ({ id, score })).sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
}

export function cosineSimilarity(a: number[], b: number[]): number | null {
  if (a.length !== b.length) return null;
  let cross = 0;
  let magnitudeA = 0;
  let magnitudeB = 0;
  for (let index = 0; index < a.length; index++) {
    const x = a[index]!;
    const y = b[index]!;
    cross += x * y;
    magnitudeA += x * x;
    magnitudeB += y * y;
  }
  const score = cross / Math.sqrt(magnitudeA * magnitudeB);
  return Number.isFinite(score) ? Math.max(-1, Math.min(1, score)) : null;
}

function snippet(query: string, length: number) {
  const firstWord = query.match(/[\p{L}\p{N}]+/u)?.[0];
  if (!firstWord) return sql<string>`left(${messageSearchDocuments.documentText}, ${length})`;
  return sql<string>`substring(${messageSearchDocuments.documentText},
    greatest(position(lower(${firstWord}) in lower(${messageSearchDocuments.documentText})) - 72, 1), ${length})`;
}

export class SearchService {
  private readonly ai: AIProviderSettings;
  private capabilities?: Promise<{ bm25: boolean; vectorSchema: string | null }>;

  constructor(private readonly db: Db, private readonly authz: AuthzService, options: SearchServiceOptions = {}) {
    this.ai = new AIProviderSettings(db, authz, options);
  }

  async search(actor: ActorContext, input: SearchInput): Promise<SearchResult> {
    this.authz.requireScope(actor, "messages:read");
    const data = parseSearchInput(searchQuerySchema, input);
    if (data.inboxId) {
      const inbox = await this.authz.requireInbox(actor, data.inboxId, "read", "messages:read");
      if (data.organizationId && inbox.organizationId !== data.organizationId) throw new ValidationError("Inbox does not match organization");
    }
    const fingerprint = hashQuery(data);
    const cursor = decodeCursor(data.cursor, fingerprint);
    const capability = await this.getCapabilities();
    let active: Awaited<ReturnType<AIProviderSettings["active"]>> | null = null;
    let unavailable: DegradedReason = null;
    try {
      active = await this.ai.active("embedding");
      if (!active) unavailable = "embedding_not_configured";
    } catch {
      unavailable = "embedding_unavailable";
    }
    if (!data.enhanced_search || cursor?.mode === "lexical") {
      return this.lexicalPage(actor, data, fingerprint, capability.bm25, cursor?.mode === "lexical" ? cursor.reason : null,
        !!active, cursor?.mode === "lexical" ? cursor : undefined);
    }
    let vector: number[] | undefined;
    try {
      if (active?.model.kind === "embedding") {
        const [available] = await this.db.select({ id: messageEmbeddings.id }).from(messageEmbeddings)
          .innerJoin(messageSearchDocuments, and(eq(messageSearchDocuments.messageId, messageEmbeddings.messageId),
            eq(messageSearchDocuments.revision, messageEmbeddings.sourceRevision)))
          .innerJoin(messages, eq(messages.id, messageSearchDocuments.messageId))
          .innerJoin(inboxes, and(eq(inboxes.id, messages.inboxId), eq(inboxes.organizationId, messages.organizationId)))
          .where(and(this.scope(actor, data), eq(messageEmbeddings.aiProviderConfigId, active.id),
            eq(messageEmbeddings.model, active.indexModel), eq(messageEmbeddings.chunkIndex, 0))).limit(1);
        if (available) [vector] = await this.ai.embed(active.model, [data.query]);
        else unavailable = "index_not_ready";
      }
    } catch {
      unavailable = "embedding_unavailable";
    }
    if (!active || !vector) {
      if (cursor) throw new ValidationError("Search results changed; start a new search");
      return this.lexicalPage(actor, data, fingerprint, capability.bm25, unavailable ?? "embedding_unavailable", !!active);
    }
    const modelIdentity = `${active.id}:${active.indexModel}`;
    if (cursor && cursor.model !== modelIdentity) throw new ValidationError("Search results changed; start a new search");
    const [lexical, semantic] = await Promise.all([
      this.lexical(actor, data, candidateLimit, capability.bm25),
      this.nearest(actor, data, active.id, active.indexModel, vector, capability.vectorSchema),
    ]);
    if (!semantic.rows.length) {
      if (cursor) throw new ValidationError("Search results changed; start a new search");
      return this.lexicalPage(actor, data, fingerprint, capability.bm25, "index_not_ready", true);
    }
    let ranked = reciprocalRankFusion(lexical.rows, semantic.rows);
    let rerankerApplied = false;
    let degradedReason: DegradedReason = null;
    try {
      const reranker = await this.ai.active("reranker");
      if (reranker && ranked.length > 1) {
        const top = ranked.slice(0, rerankLimit);
        const documents = await this.db.select({ id: messages.id, text: snippet(data.query, 4200) })
          .from(messageSearchDocuments).innerJoin(messages, eq(messages.id, messageSearchDocuments.messageId))
          .innerJoin(inboxes, and(eq(inboxes.id, messages.inboxId), eq(inboxes.organizationId, messages.organizationId)))
          .where(and(this.scope(actor, data), inArray(messages.id, top.map(({ id }) => id))));
        const documentById = new Map(documents.map(({ id, text }) => [id, text]));
        const visible = top.filter(({ id }) => documentById.has(id));
        if (visible.length > 1) {
          const results = await this.ai.rerank(reranker.model, data.query, visible.map(({ id }) => documentById.get(id)!));
          const reordered = results.map(({ index }) => visible[index]!);
          const rerankedIds = new Set(reordered.map(({ id }) => id));
          ranked = [...reordered, ...ranked.filter(({ id }) => !rerankedIds.has(id))];
          rerankerApplied = true;
        }
      }
    } catch {
      degradedReason = "reranker_unavailable";
    }
    const ranking = createHash("sha256").update(JSON.stringify(ranked.map(({ id }) => id))).digest("base64url");
    const previous = cursor ? ranked.findIndex(({ id }) => id === cursor.id) : -1;
    if (cursor && (previous < 0 || cursor.ranking !== ranking)) throw new ValidationError("Search results changed; start a new search");
    const selected = ranked.slice(previous + 1, previous + 1 + data.limit);
    const display = await this.db.select({ ...summary, snippet: snippet(data.query, 320) })
      .from(messageSearchDocuments).innerJoin(messages, eq(messages.id, messageSearchDocuments.messageId))
      .innerJoin(inboxes, and(eq(inboxes.id, messages.inboxId), eq(inboxes.organizationId, messages.organizationId)))
      .where(and(this.scope(actor, data), inArray(messages.id, selected.map(({ id }) => id))));
    const byId = new Map(display.map((hit) => [hit.id, hit]));
    const items = selected.flatMap(({ id, score }) => {
      const row = byId.get(id);
      return row ? [dto({ ...row, score })] : [];
    });
    const tail = selected.at(-1);
    const nextCursor = tail && previous + 1 + selected.length < ranked.length
      ? encodeCursor({ mode: "hybrid", query: fingerprint, model: modelIdentity, ranking, id: tail.id }) : null;
    return { items, nextCursor, mode: "hybrid", engine: lexical.engine, vectorEngine: semantic.engine,
      rerankerApplied, degradedReason, enhancedSearchAvailable: true };
  }

  listAIProviders(actor: ActorContext) {
    return this.ai.list(actor);
  }

  saveAIProvider(actor: ActorContext, input: AIProviderInput) {
    return this.ai.save(actor, input);
  }

  testAIProvider(actor: ActorContext, input: AIProviderInput) {
    return this.ai.test(actor, input);
  }

  removeAIProvider(actor: ActorContext, id: string) {
    return this.ai.remove(actor, id);
  }

  async reindex(actor: ActorContext) {
    await this.authz.requirePlatformAdmin(actor);
    const active = await this.ai.active("embedding");
    if (!active) throw new ValidationError("An enabled embedding model is required");
    const { rows: [invalidated] } = await this.db.execute<{ count: number }>(sql`
      with changed as (
        update message_embeddings set source_revision = 0
        where ai_provider_config_id = ${active.id} and model = ${active.indexModel} and source_revision <> 0 returning 1
      ) select count(*)::int as count from changed
    `);
    await this.db.update(backgroundJobs).set({ status: "pending", attempts: 0, runAt: new Date(), updatedAt: new Date(), lastError: null })
      .where(and(eq(backgroundJobs.jobType, SEARCH_INDEX_JOB), eq(backgroundJobs.status, "failed"),
        eq(sql`${backgroundJobs.payload}->>'configId'`, active.id)));
    return { invalidatedChunks: invalidated?.count ?? 0, queued: await this.enqueueIndexBackfill() };
  }

  async getStatus(actor: ActorContext) {
    await this.authz.requirePlatformAdmin(actor);
    const [embedding, reranker] = await Promise.all([
      this.ai.active("embedding").catch(() => null), this.ai.active("reranker").catch(() => null),
    ]);
    const { rows: [status] } = await this.db.execute<{
      total: number; indexed: number; failed: number;
    }>(sql`
      with coverage as (
        select d.message_id, e.id as embedding_id, j.status as job_status, j.payload->>'indexModel' as job_model
        from message_search_documents d join messages m on m.id = d.message_id
        left join message_embeddings e on e.message_id = d.message_id and e.ai_provider_config_id = ${embedding?.id ?? null}
          and e.model = ${embedding?.indexModel ?? null} and e.source_revision = d.revision and e.chunk_index = 0
        left join background_jobs j on j.organization_id = m.organization_id and j.job_type = ${SEARCH_INDEX_JOB}
          and j.idempotency_key = ${embedding ? `${embedding.id.length}:${embedding.id}` : null}::text || m.id
      )
      select count(*)::int as total,
        count(*) filter (where embedding_id is not null)::int as indexed,
        count(*) filter (where embedding_id is null and job_status = 'failed'
          and (job_model is null or job_model = ${embedding?.indexModel ?? null}))::int as failed
      from coverage
    `);
    const configured = !!embedding;
    const total = status?.total ?? 0;
    const indexed = status?.indexed ?? 0;
    const failed = status?.failed ?? 0;
    const capabilities = await this.getCapabilities();
    return {
      embeddingConfigured: configured, rerankerConfigured: !!reranker,
      status: configured ? indexed === total ? "ready" as const : "indexing" as const : "disabled" as const,
      total, indexed, failed, pending: configured ? Math.max(total - indexed - failed, 0) : 0,
      engine: capabilities.bm25 ? "bm25" as const : "postgres" as const,
      vectorEngine: capabilities.vectorSchema ? "pgvector" as const : "cosine" as const,
    };
  }

  enqueueIndexBackfill(limit?: number) {
    return enqueueSearchBackfill(this.db, this.ai, limit);
  }

  processIndexJob(job: Job, signal?: AbortSignal) {
    return processSearchIndex(this.db, this.ai, job, signal);
  }

  private async lexicalPage(
    actor: ActorContext, input: Query, fingerprint: string, bm25: boolean, reason: DegradedReason,
    enhancedSearchAvailable: boolean, cursor?: LexicalCursor,
  ): Promise<SearchResult> {
    const { engine, rows } = await this.lexical(actor, input, input.limit + 1, bm25, cursor);
    const items = rows.slice(0, input.limit);
    const tail = items.at(-1);
    const nextCursor = tail && rows.length > input.limit ? encodeCursor({
      mode: "lexical", engine, query: fingerprint, score: tail.score, at: tail.messageAt, id: tail.id, reason,
    }) : null;
    return { items, nextCursor, mode: "lexical", engine, vectorEngine: null, rerankerApplied: false,
      degradedReason: reason, enhancedSearchAvailable };
  }

  private async lexical(actor: ActorContext, input: Query, limit: number, bm25: boolean, cursor?: LexicalCursor) {
    if (bm25 && cursor?.engine !== "postgres") {
      try {
        return { engine: "bm25" as const, rows: await this.lexicalLookup(actor, input, limit, "bm25", cursor) };
      } catch (error) {
        if (!capabilityError(error)) throw error;
      }
    }
    if (cursor?.engine === "bm25") throw new ValidationError("Search results changed; start a new search");
    return { engine: "postgres" as const, rows: await this.lexicalLookup(actor, input, limit, "postgres", cursor) };
  }

  private async lexicalLookup(actor: ActorContext, input: Query, limit: number, engine: Engine, cursor?: LexicalCursor) {
    const query = sql`websearch_to_tsquery('simple', ${input.query})`;
    const bm25 = engine === "bm25";
    const rank = bm25
      ? sql`pdb.score(${messageSearchDocuments.messageId})`
      : sql`ts_rank_cd(${messageSearchDocuments.searchVector}, ${query})`;
    const matches = bm25
      ? sql`${messageSearchDocuments.messageId} @@@ pdb.parse(${input.query}, lenient => true)`
      : sql`${messageSearchDocuments.searchVector} @@ ${query}`;
    const ranked = this.db.$with("ranked_search").as(this.db.select({
      ...summary, snippet: snippet(input.query, 320).as("snippet"),
      cursorAt: sql`date_trunc('milliseconds', ${messages.messageAt})`.as("cursor_at"),
      score: sql<number>`${rank}::double precision`.mapWith(Number).as("score"),
    }).from(messageSearchDocuments).innerJoin(messages, eq(messages.id, messageSearchDocuments.messageId))
      .innerJoin(inboxes, and(eq(inboxes.id, messages.inboxId), eq(inboxes.organizationId, messages.organizationId)))
      .where(and(this.scope(actor, input), matches)));
    const page = cursor ? sql`(${ranked.score}, ${ranked.cursorAt}, ${ranked.id}) <
      (${cursor.score}::double precision, ${cursor.at}::timestamptz, ${cursor.id})` : undefined;
    const rows = await this.db.with(ranked).select().from(ranked).where(page)
      .orderBy(desc(ranked.score), desc(ranked.cursorAt), desc(ranked.id)).limit(limit);
    return rows.map(({ cursorAt: _cursorAt, ...row }) => dto(row));
  }

  private async nearest(
    actor: ActorContext, query: Query, configId: string, indexModel: string, vector: number[], vectorSchema: string | null,
  ): Promise<{ engine: "pgvector" | "cosine"; rows: ScoredId[] }> {
    if (vectorSchema) {
      try {
        const schema = sql.identifier(vectorSchema);
        const distance = sql`search_embedding OPERATOR(${schema}.<=>) ${JSON.stringify(vector)}::${schema}.vector`;
        const score = sql<number>`max(1 - (${distance}))`.mapWith(Number);
        const rows = await this.db.select({ id: messages.id, score }).from(messageEmbeddings)
          .innerJoin(messageSearchDocuments, and(eq(messageSearchDocuments.messageId, messageEmbeddings.messageId),
            eq(messageSearchDocuments.revision, messageEmbeddings.sourceRevision)))
          .innerJoin(messages, eq(messages.id, messageSearchDocuments.messageId))
          .innerJoin(inboxes, and(eq(inboxes.id, messages.inboxId), eq(inboxes.organizationId, messages.organizationId)))
          .where(and(this.scope(actor, query), eq(messageEmbeddings.aiProviderConfigId, configId), eq(messageEmbeddings.model, indexModel),
            sql`cardinality(${messageEmbeddings.embedding}) = ${vector.length}`))
          .groupBy(messages.id).orderBy(desc(score), messages.id).limit(candidateLimit);
        return { engine: "pgvector", rows };
      } catch (error) {
        if (!capabilityError(error)) throw error;
      }
    }
    return { engine: "cosine", rows: await this.cosineNearest(actor, query, configId, indexModel, vector) };
  }

  private async cosineNearest(actor: ActorContext, query: Query, configId: string, indexModel: string, vector: number[]) {
    let cursor: { id: string; chunk: number } | undefined;
    let current: ScoredId | undefined;
    const ranked: ScoredId[] = [];
    const add = (entry: ScoredId) => {
      const insertion = ranked.findIndex((row) => row.score < entry.score || (row.score === entry.score && row.id > entry.id));
      if (insertion >= 0) ranked.splice(insertion, 0, entry);
      else if (ranked.length < candidateLimit) ranked.push(entry);
      if (ranked.length > candidateLimit) ranked.pop();
    };
    for (;;) {
      const rows: Array<{ id: string; chunk: number; vector: number[] }> = await this.db.select({
        id: messageEmbeddings.messageId, chunk: messageEmbeddings.chunkIndex, vector: messageEmbeddings.embedding,
      }).from(messageEmbeddings).innerJoin(messageSearchDocuments, and(
        eq(messageSearchDocuments.messageId, messageEmbeddings.messageId), eq(messageSearchDocuments.revision, messageEmbeddings.sourceRevision),
      )).innerJoin(messages, eq(messages.id, messageSearchDocuments.messageId))
        .innerJoin(inboxes, and(eq(inboxes.id, messages.inboxId), eq(inboxes.organizationId, messages.organizationId)))
        .where(and(this.scope(actor, query), eq(messageEmbeddings.aiProviderConfigId, configId), eq(messageEmbeddings.model, indexModel),
          cursor ? or(gt(messageEmbeddings.messageId, cursor.id), and(eq(messageEmbeddings.messageId, cursor.id),
            gt(messageEmbeddings.chunkIndex, cursor.chunk))) : undefined,
        )).orderBy(asc(messageEmbeddings.messageId), asc(messageEmbeddings.chunkIndex)).limit(cosineBatchSize);
      for (const row of rows) {
        if (current && current.id !== row.id) {
          add(current);
          current = undefined;
        }
        const score = cosineSimilarity(vector, row.vector);
        if (score !== null && (!current || score > current.score)) current = { id: row.id, score };
      }
      if (rows.length < cosineBatchSize) break;
      cursor = rows.at(-1);
    }
    if (current) add(current);
    return ranked;
  }

  private scope(actor: ActorContext, query: Query) {
    return and(visibleInboxPredicate(actor, query.organizationId), query.inboxId ? eq(messages.inboxId, query.inboxId) : undefined,
      query.direction ? eq(messages.direction, query.direction) : undefined,
      query.labelId ? exists(this.db.select({ id: messageLabels.labelId }).from(messageLabels)
        .where(and(eq(messageLabels.messageId, messages.id), eq(messageLabels.labelId, query.labelId)))) : undefined);
  }

  private getCapabilities() {
    this.capabilities ??= this.db.execute<{ bm25: boolean; vector_schema: string | null }>(sql`
      select exists (select 1 from pg_class c join pg_index i on i.indexrelid = c.oid
          where c.oid = to_regclass('message_search_documents_bm25_idx') and i.indisvalid) as bm25,
        (select n.nspname from pg_extension e join pg_namespace n on n.oid = e.extnamespace
          where e.extname = 'vector' and exists (select 1 from pg_attribute
            where attrelid = to_regclass('message_embeddings') and attname = 'search_embedding' and not attisdropped)) as vector_schema
    `).then(({ rows: [row] }) => ({ bm25: row?.bm25 ?? false, vectorSchema: row?.vector_schema ?? null }))
      .catch((error: unknown) => {
        this.capabilities = undefined;
        throw error;
      });
    return this.capabilities;
  }
}
