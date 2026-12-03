import { aiProviderConfigs, backgroundJobs, messageEmbeddings, messageSearchDocuments, messages, type Db } from "@openagentinbox/db";
import { and, eq, gt, sql } from "drizzle-orm";
import { z } from "zod";
import type { AIProviderSettings } from "./ai-search-provider";

export const SEARCH_INDEX_JOB = "search.index";
export const SEARCH_BACKFILL_JOB = "search.backfill";
type SearchJob = typeof backgroundJobs.$inferSelect;

const chunkSize = 2048;
const overlap = 128;
const batchSize = 8;

export function embeddingChunks(document: string): string[] {
  const characters = Array.from(document.trim() || "Email message");
  const chunks: string[] = [];
  for (let start = 0; start < characters.length; start += chunkSize - overlap) {
    chunks.push(characters.slice(start, start + chunkSize).join(""));
    if (start + chunkSize >= characters.length) break;
  }
  return chunks;
}

export async function enqueueSearchBackfill(db: Db, ai: AIProviderSettings, limit = 200): Promise<number> {
  const size = z.number().int().min(1).max(1000).parse(limit);
  const active = await ai.active("embedding");
  if (!active) return 0;
  const { id: configId, indexModel } = active;
  const inserted = await db.execute<{ id: string }>(sql`
    insert into background_jobs (id, organization_id, job_type, payload, idempotency_key)
    select gen_random_uuid()::text, m.organization_id, ${SEARCH_INDEX_JOB},
      jsonb_build_object('messageId', m.id, 'configId', c.id, 'indexModel', ${indexModel}::text),
      length(c.id)::text || ':' || c.id || m.id
    from message_search_documents d
    join messages m on m.id = d.message_id
    join ai_provider_configs c on c.id = ${configId} and c.enabled
    left join background_jobs j on j.organization_id = m.organization_id and j.job_type = ${SEARCH_INDEX_JOB}
      and j.idempotency_key = length(c.id)::text || ':' || c.id || m.id
    where (j.id is null or j.status = 'completed'
      or (j.status = 'failed' and j.payload->>'indexModel' <> ${indexModel}))
      and not exists (select 1 from message_embeddings e
        where e.message_id = d.message_id and e.ai_provider_config_id = c.id
          and e.model = ${indexModel} and e.source_revision = d.revision and e.chunk_index = 0)
    order by d.updated_at, d.message_id
    limit ${size}
    on conflict (organization_id, job_type, idempotency_key) do update
      set status = 'pending', attempts = 0, run_at = now(), last_error = null, updated_at = now(), payload = excluded.payload
      where background_jobs.status = 'completed'
        or (background_jobs.status = 'failed' and background_jobs.payload->>'indexModel' <> ${indexModel})
    returning id
  `);
  return inserted.rows.length;
}

function activeJob(job: SearchJob & { lockToken: string }) {
  return and(eq(backgroundJobs.id, job.id), eq(backgroundJobs.lockToken, job.lockToken),
    eq(backgroundJobs.status, "running"), gt(backgroundJobs.leaseExpiresAt, sql`now()`));
}

export async function processSearchIndex(
  db: Db, ai: AIProviderSettings, job: SearchJob, signal?: AbortSignal,
): Promise<{ retryAt?: Date }> {
  const { messageId, configId } = job.payload;
  if (job.jobType !== SEARCH_INDEX_JOB || !job.organizationId || !job.lockToken
    || typeof messageId !== "string" || typeof configId !== "string") return {};
  const claimed = { ...job, lockToken: job.lockToken };
  signal?.throwIfAborted();
  const [document] = await db.select({
    text: messageSearchDocuments.documentText, revision: messageSearchDocuments.revision,
  }).from(messageSearchDocuments).innerJoin(messages, eq(messages.id, messageSearchDocuments.messageId))
    .innerJoin(backgroundJobs, activeJob(claimed)).where(and(
      eq(messages.id, messageId), eq(messages.organizationId, job.organizationId),
    ));
  if (!document) return {};
  const current = await ai.active("embedding");
  if (!current || current.id !== configId) return {};
  const indexModel = current.indexModel;
  const [indexed] = await db.select({ id: messageEmbeddings.id }).from(messageEmbeddings).where(and(
    eq(messageEmbeddings.messageId, messageId), eq(messageEmbeddings.aiProviderConfigId, configId),
    eq(messageEmbeddings.model, indexModel),
    eq(messageEmbeddings.sourceRevision, document.revision), eq(messageEmbeddings.chunkIndex, 0),
  ));
  if (indexed) return {};
  const [owned] = await db.update(backgroundJobs).set({ payload: { ...job.payload, indexModel } })
    .where(activeJob(claimed)).returning({ id: backgroundJobs.id });
  if (!owned) return {};

  const chunks = embeddingChunks(document.text);
  const vectors: number[][] = [];
  for (let start = 0; start < chunks.length; start += batchSize) {
    signal?.throwIfAborted();
    vectors.push(...await ai.embed(current.model, chunks.slice(start, start + batchSize), signal));
  }

  return db.transaction(async (tx) => {
    // The projection trigger locks the message before touching the job row.
    const [message] = await tx.select({ id: messages.id }).from(messages)
      .where(and(eq(messages.id, messageId), eq(messages.organizationId, claimed.organizationId!))).for("no key update");
    if (!message) return {};
    const [latest] = await tx.select({ revision: messageSearchDocuments.revision }).from(messageSearchDocuments)
      .where(eq(messageSearchDocuments.messageId, messageId));
    const [lease] = await tx.select({ id: backgroundJobs.id }).from(backgroundJobs).where(activeJob(claimed)).for("update");
    if (!lease) return {};
    if (latest?.revision !== document.revision) return { retryAt: new Date() };
    const [enabled] = await tx.select({ id: aiProviderConfigs.id }).from(aiProviderConfigs)
      .where(and(eq(aiProviderConfigs.id, configId), eq(aiProviderConfigs.enabled, true))).for("share");
    if (!enabled) return {};
    await tx.delete(messageEmbeddings).where(and(
      eq(messageEmbeddings.messageId, messageId), eq(messageEmbeddings.aiProviderConfigId, configId),
      eq(messageEmbeddings.model, indexModel),
    ));
    await tx.insert(messageEmbeddings).values(vectors.map((embedding, chunkIndex) => ({
      messageId, aiProviderConfigId: configId, model: indexModel, sourceRevision: document.revision, chunkIndex, embedding,
    })));
    return {};
  });
}
