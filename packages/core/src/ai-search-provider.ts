import { createHash } from "node:crypto";
import { aiProviderConfigs, decryptSecret, encryptSecret, type Db } from "@openagentinbox/db";
import { NotFoundError, SsrfBlockedError, ValidationError, type ActorContext } from "@openagentinbox/shared";
import { pinnedHttpRequest } from "@openagentinbox/shared/pinned-http";
import { assertSafeExternalUrl, type HostResolver } from "@openagentinbox/shared/ssrf";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { discoverAIProviderModels } from "./ai-provider-catalog";
import { requestEmbeddings, requestRerank } from "./ai-provider-inference";
import { AI_PROVIDER_PRESETS, resolveAIProviderEndpoint } from "./ai-provider-presets";
import type { AuthzService } from "./authz";
import {
  aiModelSelectionSchema, aiProviderCatalogInputSchema, aiProviderInputSchema, parseSearchInput,
  type AIModelSelection, type AIProviderCatalogInput, type AIProviderInput,
} from "./search-input";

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

const connectionTestInput = ["OpenAgentInbox model connection test"];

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

  async discoverModels(actor: ActorContext, input: AIProviderCatalogInput, signal?: AbortSignal) {
    await this.authz.requirePlatformAdmin(actor);
    input = parseSearchInput(aiProviderCatalogInputSchema, input);
    let apiKey = input.apiKey;
    if (apiKey === undefined && AI_PROVIDER_PRESETS[input.provider].discoveryAuth !== "none") {
      const existing = await this.slot(this.db, input.kind);
      const { driver, endpoint } = this.selectionDestination(input, existing);
      const overrides = this.environment(input.kind, driver);
      if (overrides.endpoint === endpoint && (overrides.driver ?? driver) === driver) apiKey = overrides.apiKey;
      if (apiKey === undefined && existing) {
        const { model } = this.effectiveModel(this.readModel(existing));
        if (model.driver === driver && model.endpoint === endpoint) apiKey = model.apiKey ?? undefined;
      }
    }
    return discoverAIProviderModels({ ...input, apiKey }, {
      request: this.request, resolveHostname: this.options.resolveHostname, signal,
    });
  }

  async saveSelection(actor: ActorContext, input: AIModelSelection) {
    await this.authz.requirePlatformAdmin(actor);
    const { draft } = await this.prepareSelection(input);
    return this.save(actor, draft);
  }

  async testSelection(actor: ActorContext, input: AIModelSelection): ReturnType<AIProviderSettings["test"]> {
    await this.authz.requirePlatformAdmin(actor);
    try {
      const { draft, detectedDimensions } = await this.prepareSelection(input);
      return detectedDimensions === undefined
        ? await this.test(actor, draft)
        : { status: "passed", dimensions: detectedDimensions };
    } catch (error) {
      if (error instanceof SsrfBlockedError) throw error;
      return { status: "failed" };
    }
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
    const probe = parseSearchInput(aiProviderInputSchema.options[0], { ...model, dimensions: 1 });
    if (probe.apiKey && !probe.endpoint.startsWith("https:")) throw new ValidationError("AI credentials require HTTPS");
    return parseSearchInput(aiProviderInputSchema, { ...model, dimensions: await this.detectDimensions(probe) });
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
    if (model.kind === "embedding") await this.embed(model, connectionTestInput);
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
        const [embedding] = await this.embed(model, connectionTestInput);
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
    return (await requestEmbeddings(model, inputs, this.post, signal)).map(normalizeVector);
  }

  async rerank(model: RerankingModel, query: string, documents: string[], signal?: AbortSignal) {
    return requestRerank(model, query, documents, this.post, signal);
  }

  private post = async (model: { endpoint: string; apiKey?: string | null }, data: object, signal?: AbortSignal,
    extraHeaders?: Record<string, string>) => {
    const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json", ...extraHeaders };
    if (model.apiKey) headers.Authorization = `Bearer ${model.apiKey}`;
    const response = await this.request(model.endpoint, {
      method: "POST", headers, body: JSON.stringify(data), signal, resolveHostname: this.options.resolveHostname,
      timeoutMs: 15_000, maxResponseBytes: 2 * 1024 * 1024,
    });
    if (!response.ok) throw new Error("AI model request failed");
    return response.json() as Promise<unknown>;
  };

  private selectionDestination(input: Omit<AIProviderCatalogInput, "apiKey">, existing?: ProviderRow) {
    const driver = input.provider === "custom"
      ? input.kind === "embedding" ? "openai-compatible" : input.customDriver ?? "openai-compatible"
      : input.provider;
    const preserveEndpoint = input.provider === "custom" && input.baseUrl && existing &&
      existing.driver === driver && existing.endpoint === input.baseUrl;
    const endpoint = preserveEndpoint ? existing.endpoint
      : resolveAIProviderEndpoint(input.kind, input.provider, input.baseUrl, input.customDriver);
    return { driver, endpoint };
  }

  private selectionDraft(kind: AIModel["kind"], driver: string, endpoint: string,
    fields: { model: string; apiKey?: string; dimensions: number }) {
    const { dimensions, model, apiKey } = fields;
    return parseSearchInput(aiProviderInputSchema, {
      model, apiKey, kind, driver, endpoint, ...(kind === "embedding" ? { dimensions } : {}),
    });
  }

  private async prepareSelection(input: AIModelSelection): Promise<{ draft: AIModel; detectedDimensions?: number }> {
    const data = parseSearchInput(aiModelSelectionSchema, input);
    const existing = await this.slot(this.db, data.kind);
    const { driver, endpoint } = this.selectionDestination(data, existing);
    const dimensions = data.dimensions ?? this.environment(data.kind, driver).dimensions;
    const draft = this.selectionDraft(data.kind, driver, endpoint, { ...data, dimensions: dimensions ?? 1 });
    const stored = this.preserveLockedFields(draft, existing);
    const { model } = this.effectiveModel(this.resolveModel(stored, existing).model);
    if (AI_PROVIDER_PRESETS[data.provider].requiresApiKey && !model.apiKey) {
      throw new ValidationError("An API key is required for this AI provider");
    }
    if (draft.kind === "embedding" && model.kind === "embedding" && dimensions === undefined) {
      const detectedDimensions = await this.detectDimensions(model);
      return { draft: { ...draft, dimensions: detectedDimensions }, detectedDimensions };
    }
    return { draft };
  }

  private async detectDimensions(model: EmbeddingModel) {
    const [values] = await requestEmbeddings({ ...model, dimensions: undefined }, connectionTestInput, this.post);
    if (!values) throw new ValidationError("Embedding dimensions could not be detected");
    return normalizeVector(values).length;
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
