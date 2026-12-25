import { createHash } from "node:crypto";
import {
  backgroundJobs, inboxes, messageEmbeddings, messageLabels, messageSearchDocuments, messages, threads, type Db,
} from "@openagentinbox/db";
import { ValidationError, type ActorContext } from "@openagentinbox/shared";
import { and, asc, desc, eq, exists, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { AIProviderSettings, type SearchServiceOptions } from "./ai-search-provider";
import { hasScope, type AuthzService } from "./authz";
import { inboxMessageSearchSchema, type InboxFilterCriteria, type InboxFolder } from "./inbox-filter-input";
import { inboxMessagePredicate, outboundRecipientPreview, withRecipientPreview } from "./inbox-message-scope";
import { visibleInboxPredicate } from "./inbox-service";
import { enqueueSearchBackfill, processSearchIndex, SEARCH_INDEX_JOB } from "./search-index";
import {
  parseSearchInput, searchQuerySchema, searchResultSchema,
  type AIModelSelection, type AIProviderCatalogInput, type AIProviderInput, type SearchInput, type SearchResult,
} from "./search-input";

type Query = z.output<typeof searchQuerySchema> & { folder?: InboxFolder; criteria?: InboxFilterCriteria; byThread?: true };
type SearchHit = SearchResult["items"][number];
type Engine = SearchResult["engine"];
type DegradedReason = SearchResult["degradedReason"];
type Job = typeof backgroundJobs.$inferSelect;
type ScoredId = { id: string; score: number };
type SearchCapabilities = { bm25: boolean; vectorSchema: string | null };
type HybridIndex = { configId: string; model: string; vector: number[] };
const rerankLimit = 24;
const cursorSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("lexical"), query: z.string(), engine: searchResultSchema.shape.engine,
    score: z.number(), at: z.iso.datetime(), id: z.string(),
    reason: searchResultSchema.shape.degradedReason,
  }),
  z.object({ mode: z.literal("hybrid"), query: z.string(), model: z.string(), head: z.string().nullable(),
    id: z.string(), score: z.number() }),
]);
type SearchCursor = z.infer<typeof cursorSchema>;
type LexicalCursor = Extract<SearchCursor, { mode: "lexical" }>;

const summary = {
  id: messages.id, inboxId: messages.inboxId, organizationId: messages.organizationId, threadId: messages.threadId,
  subject: messages.subject, fromAddress: messages.fromAddress, fromName: messages.fromName, direction: messages.direction,
  subaddress: messages.subaddress,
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

function snippet(actor: ActorContext, query: string, length: number) {
  const source = hasScope(actor, "attachments:read") ? messageSearchDocuments.documentText
    : sql`concat_ws(chr(10), ${messages.fromAddress}, ${messages.fromName}, ${messages.subject},
        left(${messages.textBody}, 24576), regexp_replace(left(${messages.sanitizedHtml}, 65536), '<[^>]*>', ' ', 'g'))`;
  const firstWord = query.match(/[\p{L}\p{N}]+/u)?.[0];
  if (!firstWord) return sql<string>`left(${source}, ${length})`;
  return sql<string>`substring(${source}, greatest(position(lower(${firstWord}) in lower(${source})) - 72, 1), ${length})`;
}

function lexicalRanking(input: string, bm25: boolean) {
  const query = sql`websearch_to_tsquery('simple', ${input})`;
  return bm25 ? {
    score: sql`pdb.score(${messageSearchDocuments.messageId})`,
    matches: sql`${messageSearchDocuments.messageId} @@@ pdb.parse(${input}, lenient => true)`,
  } : {
    score: sql`ts_rank_cd(${messageSearchDocuments.searchVector}, ${query})`,
    matches: sql`${messageSearchDocuments.searchVector} @@ ${query}`,
  };
}

export class SearchService {
  private readonly ai: AIProviderSettings;
  private capabilities?: Promise<SearchCapabilities>;

  constructor(private readonly db: Db, private readonly authz: AuthzService, options: SearchServiceOptions = {}) {
    this.ai = new AIProviderSettings(db, authz, options);
  }

  async search(actor: ActorContext, input: SearchInput): Promise<SearchResult> {
    this.authz.requireScope(actor, "messages:read");
    return this.searchPage(actor, parseSearchInput(searchQuerySchema, input));
  }

  async searchThreads(actor: ActorContext, input: SearchInput) {
    this.authz.requireScope(actor, "messages:read");
    const data = parseSearchInput(searchQuerySchema, input);
    const page = await this.searchPage(actor, { ...data, byThread: true });
    if (!page.items.length) return { ...page, items: [] };
    const rows = await this.db.select({ thread: threads }).from(threads)
      .innerJoin(inboxes, and(eq(inboxes.id, threads.inboxId), eq(inboxes.organizationId, threads.organizationId)))
      .where(and(visibleInboxPredicate(actor, data.organizationId), inArray(threads.id, page.items.map(hit => hit.threadId))));
    const byId = new Map(rows.map(({ thread }) => [thread.id, thread]));
    return { ...page, items: page.items.flatMap(({ threadId, id, snippet, score }) => {
      const thread = byId.get(threadId);
      return thread ? [{ thread, messageId: id, snippet, score }] : [];
    }) };
  }

  async searchInboxMessages(actor: ActorContext, input: z.input<typeof inboxMessageSearchSchema>) {
    this.authz.requireScope(actor, "messages:read");
    const data = { ...parseSearchInput(inboxMessageSearchSchema, input), enhanced_search: true };
    const page = await this.searchPage(actor, data);
    if (!page.items.length) return { ...page, items: [] };
    const states = await this.db.select({
      id: messages.id, status: messages.status, readAt: messages.readAt, archivedAt: messages.archivedAt,
      trashedAt: messages.trashedAt, spamAt: messages.spamAt,
      starred: messages.starred, recipientPreview: outboundRecipientPreview,
    }).from(messages).innerJoin(inboxes, and(eq(inboxes.id, messages.inboxId), eq(inboxes.organizationId, messages.organizationId)))
      .where(and(this.scope(actor, data), inArray(messages.id, page.items.map(({ id }) => id))));
    const byId = new Map(states.map((state) => [state.id, withRecipientPreview(state)]));
    return { ...page, items: page.items.flatMap((hit) => {
      const state = byId.get(hit.id);
      return state ? [{ ...hit, ...state }] : [];
    }) };
  }

  private async searchPage(actor: ActorContext, data: Query): Promise<SearchResult> {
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
            eq(messageEmbeddings.model, active.indexModel), eq(messageEmbeddings.chunkIndex, 0),
            sql`cardinality(${messageEmbeddings.embedding}) = ${active.model.dimensions}`)).limit(1);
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
    const index = { configId: active.id, model: active.indexModel, vector };
    let rankingCapability = capability;
    const lookup = async (limit: number, after?: ScoredId) => {
      const variants = [rankingCapability];
      if (rankingCapability.bm25) variants.push({ ...rankingCapability, bm25: false });
      if (rankingCapability.vectorSchema) variants.push({ ...rankingCapability, vectorSchema: null });
      variants.push({ bm25: false, vectorSchema: null });
      for (const current of variants) {
        try {
          const rows = await this.hybridLookup(actor, data, index, current, limit, after);
          rankingCapability = current;
          return rows;
        } catch (error) {
          if (!capabilityError(error) || (!current.bm25 && !current.vectorSchema)) throw error;
        }
      }
      throw new Error("Search ranking unavailable");
    };
    let head: SearchHit[] = [];
    let headBoundary: ScoredId | undefined;
    let degradedReason: DegradedReason = null;
    try {
      const reranker = await this.ai.active("reranker");
      const top = reranker ? await lookup(rerankLimit) : [];
      if (reranker && top.length > 1) {
        const documents = await this.db.select({ id: messages.id, text: snippet(actor, data.query, 4200) })
          .from(messageSearchDocuments).innerJoin(messages, eq(messages.id, messageSearchDocuments.messageId))
          .innerJoin(inboxes, and(eq(inboxes.id, messages.inboxId), eq(inboxes.organizationId, messages.organizationId)))
          .where(and(this.scope(actor, data), inArray(messages.id, top.map(({ id }) => id))));
        const documentById = new Map(documents.map(({ id, text }) => [id, text]));
        if (top.every(({ id }) => documentById.has(id))) {
          const results = await this.ai.rerank(reranker.model, data.query, top.map(({ id }) => documentById.get(id)!));
          const reordered = results.map(({ index }) => top[index]!);
          const rerankedIds = new Set(reordered.map(({ id }) => id));
          head = [...reordered, ...top.filter(({ id }) => !rerankedIds.has(id))];
          headBoundary = top.at(-1);
        }
      }
    } catch {
      degradedReason = "reranker_unavailable";
    }
    const headHash = head.length
      ? createHash("sha256").update(JSON.stringify(head.map(({ id, score }) => [id, score]))).digest("base64url")
      : null;
    if (cursor && cursor.head !== headHash) throw new ValidationError("Search results changed; start a new search");
    const headPosition = cursor ? head.findIndex(({ id }) => id === cursor.id) : -1;
    const items = cursor && headPosition < 0 ? [] : head.slice(headPosition + 1, headPosition + 2 + data.limit);
    if (items.length <= data.limit) {
      items.push(...await lookup(data.limit + 1 - items.length, cursor && headPosition < 0 ? cursor : headBoundary));
    }
    const tail = items[data.limit - 1];
    const nextCursor = tail && items.length > data.limit
      ? encodeCursor({ mode: "hybrid", query: fingerprint, model: modelIdentity, head: headHash, id: tail.id, score: tail.score })
      : null;
    return { items: items.slice(0, data.limit), nextCursor, mode: "hybrid",
      engine: rankingCapability.bm25 ? "bm25" : "postgres", vectorEngine: rankingCapability.vectorSchema ? "pgvector" : "cosine",
      rerankerApplied: !!headHash, degradedReason, enhancedSearchAvailable: true };
  }

  listAIProviders(actor: ActorContext) {
    return this.ai.list(actor);
  }

  discoverAIModels(actor: ActorContext, input: AIProviderCatalogInput, signal?: AbortSignal) {
    return this.ai.discoverModels(actor, input, signal);
  }

  saveAIModel(actor: ActorContext, input: AIModelSelection) {
    return this.ai.saveSelection(actor, input);
  }

  testAIModel(actor: ActorContext, input: AIModelSelection) {
    return this.ai.testSelection(actor, input);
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
    const { score, matches } = lexicalRanking(input.query, engine === "bm25");
    const ranked = this.db.$with("ranked_search").as(this.db.select({
      ...summary, snippet: snippet(actor, input.query, 320).as("snippet"),
      cursorAt: sql`date_trunc('milliseconds', ${messages.messageAt})`.as("cursor_at"),
      score: sql<number>`${score}::double precision`.mapWith(Number).as("score"),
    }).from(messageSearchDocuments).innerJoin(messages, eq(messages.id, messageSearchDocuments.messageId))
      .innerJoin(inboxes, and(eq(inboxes.id, messages.inboxId), eq(inboxes.organizationId, messages.organizationId)))
      .where(and(this.scope(actor, input), matches)));
    // Choose winners from the entire ranking before seeking past the cursor.
    const hits = input.byThread ? this.db.selectDistinctOn([ranked.threadId]).from(ranked)
      .orderBy(ranked.threadId, desc(ranked.score), desc(ranked.cursorAt), desc(ranked.id)).as("thread_hits") : ranked;
    const page = cursor ? sql`(${hits.score}, ${hits.cursorAt}, ${hits.id}) <
      (${cursor.score}::double precision, ${cursor.at}::timestamptz, ${cursor.id})` : undefined;
    const rows = await this.db.with(ranked).select().from(hits).where(page)
      .orderBy(desc(hits.score), desc(hits.cursorAt), desc(hits.id)).limit(limit);
    return rows.map(({ cursorAt: _cursorAt, ...row }) => dto(row));
  }

  private async hybridLookup(
    actor: ActorContext, input: Query, index: HybridIndex, capability: SearchCapabilities, limit: number, after?: ScoredId,
  ) {
    const scope = this.scope(actor, input);
    const fromDocuments = eq(messages.id, messageSearchDocuments.messageId);
    const inInbox = and(eq(inboxes.id, messages.inboxId), eq(inboxes.organizationId, messages.organizationId));
    const keyword = lexicalRanking(input.query, capability.bm25);
    const lexical = this.db.$with("hybrid_lexical").as(this.db.select({
      id: messages.id,
      rank: sql`row_number() over (order by ${keyword.score} desc, ${messages.messageAt} desc, ${messages.id} desc)`.as("rank"),
    }).from(messageSearchDocuments).innerJoin(messages, fromDocuments).innerJoin(inboxes, inInbox)
      .where(and(scope, keyword.matches)));

    const schema = capability.vectorSchema ? sql.identifier(capability.vectorSchema) : null;
    const vector = index.vector;
    const similarity = schema
      ? sql`1 - (${messageEmbeddings}."search_embedding" OPERATOR(${schema}.<=>) ${JSON.stringify(vector)}::${schema}.vector)`
      : sql`(select sum(v.x::double precision * v.y) / nullif(sqrt(sum(v.x::double precision * v.x) *
          sum(v.y::double precision * v.y)), 0)
        from unnest(${messageEmbeddings.embedding}, ${`{${vector.join(",")}}`}::real[]) as v(x, y))`;
    const bestChunk = sql`max(${similarity})`;
    const semantic = this.db.$with("hybrid_semantic").as(this.db.select({
      id: messages.id,
      rank: sql`row_number() over (order by ${bestChunk} desc, ${messages.id} asc)`.as("rank"),
    }).from(messageEmbeddings).innerJoin(messageSearchDocuments, and(
      eq(messageSearchDocuments.messageId, messageEmbeddings.messageId),
      eq(messageSearchDocuments.revision, messageEmbeddings.sourceRevision),
    )).innerJoin(messages, fromDocuments).innerJoin(inboxes, inInbox)
      .where(and(scope, eq(messageEmbeddings.aiProviderConfigId, index.configId),
        eq(messageEmbeddings.model, index.model), sql`cardinality(${messageEmbeddings.embedding}) = ${vector.length}`))
      .groupBy(messages.id).having(sql`${bestChunk} is not null`));

    // Fuse the full rankings in Postgres and read only the page of hits into the server.
    const fused = this.db.$with("hybrid_scores").as(this.db.select({
      id: sql<string>`candidate.id`.as("ranked_message_id"),
      score: sql<number>`sum(1::double precision / (60 + candidate.rank))`.mapWith(Number).as("score"),
    }).from(sql`(select * from ${lexical} union all select * from ${semantic}) candidate`).groupBy(sql`candidate.id`));
    const hits = input.byThread ? this.db.selectDistinctOn([messages.threadId], { id: fused.id, score: fused.score })
      .from(fused).innerJoin(messages, eq(messages.id, fused.id))
      .orderBy(messages.threadId, desc(fused.score), asc(messages.id)).as("thread_hits") : fused;
    const rows = await this.db.with(lexical, semantic, fused)
      .select({ ...summary, snippet: snippet(actor, input.query, 320), score: hits.score }).from(hits)
      .innerJoin(messages, eq(messages.id, hits.id)).innerJoin(messageSearchDocuments, fromDocuments)
      .innerJoin(inboxes, inInbox).where(and(scope, after
        ? sql`(${hits.score} < ${after.score} or (${hits.score} = ${after.score} and ${messages.id} > ${after.id}))`
        : undefined))
      .orderBy(desc(hits.score), asc(messages.id)).limit(limit);
    return rows.map(dto);
  }

  private scope(actor: ActorContext, query: Query) {
    return and(visibleInboxPredicate(actor, query.organizationId), query.inboxId ? eq(messages.inboxId, query.inboxId) : undefined,
      inboxMessagePredicate(this.db, query.folder ?? "all", query.criteria),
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
