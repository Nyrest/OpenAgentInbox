import { createHash } from "node:crypto";
import { aiProviderConfigs, decryptSecret, encryptSecret, type Db } from "@openagentinbox/db";
import { NotFoundError, SsrfBlockedError, ValidationError, type ActorContext } from "@openagentinbox/shared";
import { pinnedHttpRequest } from "@openagentinbox/shared/pinned-http";
import { assertSafeExternalUrl, type HostResolver } from "@openagentinbox/shared/ssrf";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { AuthzService } from "./authz";
import { aiProviderInputSchema, parseSearchInput, type AIProviderInput } from "./search-input";

type ProviderRow = typeof aiProviderConfigs.$inferSelect;
type ProviderReader = Pick<Db, "select">;
type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type AIModel = z.output<typeof aiProviderInputSchema>;
type EmbeddingModel = Extract<AIModel, { kind: "embedding" }>;
type RerankingModel = Extract<AIModel, { kind: "reranker" }>;
const storedSettingsSchema = z.strictObject({ configId: z.string(), model: aiProviderInputSchema });
type ModelOverrides = Partial<{ driver: string; endpoint: string; model: string; dimensions: number; apiKey: string }>;
type LockedField = keyof ModelOverrides;

export type SearchServiceOptions = {
  env?: Record<string, string | undefined>;
  request?: typeof pinnedHttpRequest;
  resolveHostname?: HostResolver;
};

const weights = z.array(z.number()).min(1).max(4096);
const embeddingResponse = z.object({ data: z.array(z.object({ index: z.number().int().nonnegative(), embedding: weights })) });
const rerankResponse = z.object({ results: z.array(z.object({ index: z.number().int().nonnegative(), relevance_score: z.number() })) });

function publicProvider(row: ProviderRow, effective?: AIModel, lockedFields: LockedField[] = []) {
  return {
    id: row.id, kind: row.kind, driver: effective?.driver ?? row.driver, endpoint: effective?.endpoint ?? row.endpoint,
    model: effective?.model ?? row.model,
    dimensions: effective?.kind === "embedding" ? effective.dimensions : row.dimensions, enabled: row.enabled,
    hasApiKey: !!effective?.apiKey, lockedFields, envDetected: lockedFields.length > 0,
    createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
  };
}

function modelIdentity(model: AIModel) {
  return [model.driver, model.endpoint, model.model, model.kind === "embedding" ? model.dimensions : null];
}

function effectiveIndexModel(stored: AIModel, effective: AIModel) {
  const identity = JSON.stringify(modelIdentity(effective));
  return identity === JSON.stringify(modelIdentity(stored))
    ? stored.model
    : `env:${createHash("sha256").update(identity).digest("base64url")}`;
}

function normalizeVector(values: number[]): number[] {
  const scale = Math.max(...values.map(Math.abs));
  if (!scale) throw new Error("Embedding model returned a zero vector");
  const scaled = values.map((value) => value / scale);
  const norm = Math.sqrt(scaled.reduce((sum, value) => sum + value * value, 0));
  return scaled.map((value) => Math.fround(value / norm));
}

function modelEndpoint(base: string, kind: AIModel["kind"], driver: string) {
  const endpoint = new URL(base);
  const suffix = kind === "embedding" ? "/embeddings" : "/rerank";
  const path = endpoint.pathname.replace(/\/+$/, "");
  const version = driver === "cohere" ? "/v2" : "/v1";
  endpoint.pathname = path.endsWith(suffix) ? path : `${path || version}${suffix}`;
  return endpoint.href;
}

function setupDriver(kind: AIModel["kind"], driver: string) {
  return kind === "reranker" && driver === "cohere-compatible" ? "cohere" : driver;
}

export class AIProviderSettings {
  private readonly request: typeof pinnedHttpRequest;

  constructor(private readonly db: Db, private readonly authz: AuthzService, private readonly options: SearchServiceOptions) {
    this.request = options.request ?? pinnedHttpRequest;
  }

  async list(actor: ActorContext) {
    await this.authz.requirePlatformAdmin(actor);
    const rows = await this.db.select().from(aiProviderConfigs).orderBy(aiProviderConfigs.kind, desc(aiProviderConfigs.enabled),
      desc(aiProviderConfigs.updatedAt), desc(aiProviderConfigs.id));
    return rows.map((row) => {
      try {
        const { model, lockedFields } = this.effectiveModel(this.readModel(row));
        return publicProvider(row, model, lockedFields);
      } catch {
        return publicProvider(row, undefined, Object.keys(this.environment(row.kind, row.driver)) as LockedField[]);
      }
    });
  }

  async save(actor: ActorContext, input: AIProviderInput) {
    await this.authz.requirePlatformAdmin(actor);
    const data = parseSearchInput(aiProviderInputSchema, input);
    await assertSafeExternalUrl(this.environment(data.kind, data.driver).endpoint ?? data.endpoint, this.options.resolveHostname);
    return this.db.transaction(async (tx) => {
      // Serialize platform settings writes, including first configuration of a slot.
      await tx.execute(sql`select pg_advisory_xact_lock(481283506, 3)`);
      await this.authz.requirePlatformAdmin(actor, tx);
      const existing = await this.slot(tx, data.kind);
      return this.writeSlot(tx, this.preserveLockedFields(data, existing), existing);
    });
  }

  async setupModel(kind: AIModel["kind"], driver: string, fields: Record<string, string>): Promise<AIModel> {
    const normalizedDriver = setupDriver(kind, driver);
    const model = {
      kind, driver: normalizedDriver, endpoint: modelEndpoint(fields.baseUrl!, kind, normalizedDriver),
      model: fields.model, apiKey: fields.apiKey,
    };
    if (kind === "reranker") return parseSearchInput(aiProviderInputSchema, model);
    if (fields.dimensions) return parseSearchInput(aiProviderInputSchema, { ...model, dimensions: Number(fields.dimensions) });
    const probe = parseSearchInput(aiProviderInputSchema, { ...model, dimensions: 1 });
    if (probe.apiKey && !probe.endpoint.startsWith("https:")) throw new ValidationError("AI credentials require HTTPS");
    const response = embeddingResponse.parse(await this.post(probe, { model: probe.model, input: ["OpenAgentInbox model connection test"] }));
    const [result] = response.data;
    if (response.data.length !== 1 || result?.index !== 0) throw new ValidationError("Embedding dimensions could not be detected");
    return parseSearchInput(aiProviderInputSchema, { ...model, dimensions: result.embedding.length });
  }

  /** The caller holds the setup transaction and has already authorized the settings change. */
  async saveSetup(tx: Transaction, model: AIModel, onlyIfMissing: boolean) {
    await tx.execute(sql`select pg_advisory_xact_lock(481283506, 3)`);
    const existing = await this.slot(tx, model.kind);
    if (onlyIfMissing && existing) return;
    const effective = this.effectiveModel(model).model;
    await assertSafeExternalUrl(effective.endpoint, this.options.resolveHostname);
    await this.writeSlot(tx, { ...model, apiKey: model.apiKey ?? null, enabled: true }, existing);
  }

  async testSetup(model: AIModel): Promise<void> {
    if (model.apiKey && !model.endpoint.startsWith("https:")) throw new ValidationError("AI credentials require HTTPS");
    if (model.kind === "embedding") await this.embed(model, ["OpenAgentInbox model connection test"]);
    else await this.rerank(model, "connection test", ["connection test", "unrelated"]);
  }

  async isSetupActive(kind: AIModel["kind"], driver: string, fields: Record<string, string>, db: ProviderReader): Promise<boolean> {
    try {
      const active = await this.active(kind, db);
      const normalizedDriver = setupDriver(kind, driver);
      return !!active && active.model.driver === normalizedDriver && active.model.model === fields.model
        && active.model.endpoint === modelEndpoint(fields.baseUrl!, kind, normalizedDriver)
        && (active.model.kind !== "embedding" || !fields.dimensions || active.model.dimensions === Number(fields.dimensions));
    } catch {
      return false;
    }
  }

  async test(actor: ActorContext, input: AIProviderInput): Promise<{ status: "passed" | "failed"; dimensions?: number }> {
    await this.authz.requirePlatformAdmin(actor);
    const data = parseSearchInput(aiProviderInputSchema, input);
    const existing = await this.slot(this.db, data.kind);
    const { model: stored } = this.resolveModel(this.preserveLockedFields(data, existing, false), existing);
    const { model } = this.effectiveModel(stored);
    try {
      if (model.kind === "embedding") {
        const [embedding] = await this.embed(model, ["OpenAgentInbox model connection test"]);
        return { status: "passed", dimensions: embedding?.length };
      }
      await this.rerank(model, "connection test", ["connection test", "unrelated"]);
      return { status: "passed" };
    } catch (error) {
      if (error instanceof SsrfBlockedError) throw error;
      return { status: "failed" };
    }
  }

  async remove(actor: ActorContext, id: string): Promise<void> {
    await this.authz.requirePlatformAdmin(actor);
    await this.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(481283506, 3)`);
      await this.authz.requirePlatformAdmin(actor, tx);
      const [removed] = await tx.delete(aiProviderConfigs).where(eq(aiProviderConfigs.id, id)).returning({ id: aiProviderConfigs.id });
      if (!removed) throw new NotFoundError();
    });
  }

  async active<K extends AIModel["kind"]>(kind: K, db: ProviderReader = this.db): Promise<{
    id: string; model: Extract<AIModel, { kind: K }>; indexModel: string;
  } | null> {
    const [row] = await db.select().from(aiProviderConfigs).where(and(eq(aiProviderConfigs.kind, kind),
      eq(aiProviderConfigs.enabled, true)));
    if (!row || (kind === "embedding" && row.dimensions === null)) return null;
    const stored = this.readModel(row);
    const { model } = this.effectiveModel(stored);
    return { id: row.id, model: model as Extract<AIModel, { kind: K }>, indexModel: effectiveIndexModel(stored, model) };
  }

  async embed(model: EmbeddingModel, inputs: string[], signal?: AbortSignal): Promise<number[][]> {
    const response = embeddingResponse.parse(await this.post(model, {
      model: model.model, input: inputs, encoding_format: "float", dimensions: model.dimensions,
    }, signal));
    if (response.data.length !== inputs.length) throw new Error("Embedding model returned an unexpected result count");
    const ordered = response.data.slice().sort((a, b) => a.index - b.index);
    if (ordered.some(({ index, embedding }, position) => index !== position || embedding.length !== model.dimensions)) {
      throw new Error("Embedding model returned unexpected dimensions or indices");
    }
    return ordered.map(({ embedding }) => normalizeVector(embedding));
  }

  async rerank(model: RerankingModel, query: string, documents: string[], signal?: AbortSignal) {
    const response = rerankResponse.parse(await this.post(model, {
      model: model.model, query, documents, top_n: documents.length,
      ...(model.driver === "jina" ? { return_documents: false } : {}),
    }, signal));
    const entries = response.results;
    if (!entries.length || entries.length > documents.length
      || new Set(entries.map(({ index }) => index)).size !== entries.length
      || entries.some(({ index }) => index >= documents.length)) throw new Error("Reranker returned invalid document indices");
    return entries.slice().sort((a, b) => b.relevance_score - a.relevance_score || a.index - b.index);
  }

  private async post(model: { endpoint: string; apiKey?: string | null }, data: object, signal?: AbortSignal) {
    const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json" };
    if (model.apiKey) headers.Authorization = `Bearer ${model.apiKey}`;
    const response = await this.request(model.endpoint, {
      method: "POST", headers, body: JSON.stringify(data), signal, resolveHostname: this.options.resolveHostname,
      timeoutMs: 15_000, maxResponseBytes: 2 * 1024 * 1024,
    });
    if (!response.ok) throw new Error("AI model request failed");
    return response.json() as Promise<unknown>;
  }

  private async slot(db: ProviderReader, kind: AIModel["kind"]) {
    const [row] = await db.select().from(aiProviderConfigs).where(eq(aiProviderConfigs.kind, kind))
      .orderBy(desc(aiProviderConfigs.enabled), desc(aiProviderConfigs.updatedAt), desc(aiProviderConfigs.id)).limit(1);
    return row;
  }

  private async writeSlot(tx: Transaction, data: AIModel, existing?: ProviderRow) {
    const { model, enabled } = this.resolveModel(data, existing);
    const effective = this.effectiveModel(model);
    const dimensions = model.kind === "embedding" ? model.dimensions : null;
    const sameModel = existing && existing.driver === model.driver && existing.endpoint === model.endpoint
      && existing.model === model.model && existing.dimensions === dimensions;
    const id = sameModel ? existing.id : crypto.randomUUID();
    const rowValues = {
      kind: model.kind, driver: model.driver, endpoint: model.endpoint, model: model.model, enabled, dimensions,
      encryptedConfig: { encrypted: encryptSecret(JSON.stringify({ configId: id, model }), this.options.env?.APP_ENCRYPTION_KEY) },
      updatedAt: new Date(),
    };
    const [row] = sameModel
      ? await tx.update(aiProviderConfigs).set(rowValues).where(eq(aiProviderConfigs.id, id)).returning()
      : await this.replaceSlot(tx, id, rowValues);
    if (!row) throw new Error("AI configuration could not be saved");
    return publicProvider(row, effective.model, effective.lockedFields);
  }

  private async replaceSlot(
    tx: Parameters<Parameters<Db["transaction"]>[0]>[0], id: string, values: typeof aiProviderConfigs.$inferInsert,
  ) {
    await tx.delete(aiProviderConfigs).where(eq(aiProviderConfigs.kind, values.kind));
    return tx.insert(aiProviderConfigs).values({ ...values, id }).returning();
  }

  private resolveModel(data: AIModel, existing?: ProviderRow) {
    let apiKey = data.apiKey;
    if (apiKey === undefined && existing && existing.endpoint === data.endpoint && existing.driver === data.driver) {
      apiKey = this.readModel(existing).apiKey;
    }
    if (apiKey && !data.endpoint.startsWith("https:")) throw new ValidationError("AI credentials require HTTPS");
    return { model: { ...data, apiKey }, enabled: data.enabled ?? existing?.enabled ?? true };
  }

  private environment(kind: AIModel["kind"], storedDriver: string): ModelOverrides {
    const env = this.options.env ?? process.env;
    const prefix = kind === "embedding" ? "EMBEDDING" : "RERANKER";
    const selector = env[`${prefix}_PROVIDER`]?.trim();
    const base = env[`${prefix}_BASE_URL`]?.trim();
    const model = env[`${prefix}_MODEL`]?.trim();
    const apiKey = env[`${prefix}_API_KEY`]?.trim();
    const dims = kind === "embedding" ? env.EMBEDDING_DIMENSIONS?.trim() : undefined;
    const driver = selector === "cohere-compatible" && kind === "reranker" ? "cohere" : selector;
    const overrides: ModelOverrides = {};
    if (driver) overrides.driver = driver;
    if (model) overrides.model = model;
    if (apiKey) overrides.apiKey = apiKey;
    if (dims) overrides.dimensions = /^\d+$/.test(dims) ? Number(dims) : NaN;
    if (base) {
      try {
        overrides.endpoint = modelEndpoint(base, kind, driver ?? storedDriver);
      } catch {
        overrides.endpoint = base;
      }
    }
    return overrides;
  }

  private effectiveModel(stored: AIModel) {
    const overrides = this.environment(stored.kind, stored.driver);
    if (overrides.apiKey && !overrides.endpoint) throw new ValidationError("An AI environment API key requires its base URL");
    const lockedFields = Object.keys(overrides) as LockedField[];
    const differentDestination = (overrides.endpoint && overrides.endpoint !== stored.endpoint)
      || (overrides.driver && overrides.driver !== stored.driver);
    if (differentDestination && !lockedFields.includes("apiKey")) lockedFields.push("apiKey");
    const model = parseSearchInput(aiProviderInputSchema, {
      ...stored, ...overrides, apiKey: overrides.apiKey ?? (differentDestination ? undefined : stored.apiKey),
    });
    if (model.apiKey && !model.endpoint.startsWith("https:")) throw new ValidationError("AI credentials require HTTPS");
    return { model, lockedFields };
  }

  private preserveLockedFields(data: AIModel, existing?: ProviderRow, enforce = true): AIModel {
    const overrides = this.environment(data.kind, data.driver);
    if (!Object.keys(overrides).length) return data;
    const stored = existing ? this.readModel(existing) : undefined;
    const { model, lockedFields } = this.effectiveModel(stored ?? data);
    const input = { ...data } as AIModel & ModelOverrides;
    const compare = input as Record<string, unknown>;
    const effective = model as Record<string, unknown>;
    const base = stored as Record<string, unknown> | undefined;
    for (const field of lockedFields) {
      if (enforce && (field === "apiKey" ? input.apiKey !== undefined : compare[field] !== effective[field])) {
        throw new ValidationError("AI provider field is locked by the environment");
      }
      compare[field] = field === "apiKey" ? undefined : base?.[field] ?? effective[field];
    }
    return parseSearchInput(aiProviderInputSchema, input);
  }

  private readModel(row: ProviderRow): AIModel {
    const { configId, model } = storedSettingsSchema.parse(JSON.parse(
      decryptSecret(row.encryptedConfig.encrypted, this.options.env?.APP_ENCRYPTION_KEY),
    ));
    const dimensions = model.kind === "embedding" ? model.dimensions : null;
    if (configId !== row.id || model.kind !== row.kind || model.endpoint !== row.endpoint || model.driver !== row.driver
      || model.model !== row.model || dimensions !== row.dimensions) throw new Error("Invalid AI configuration binding");
    return model;
  }
}
