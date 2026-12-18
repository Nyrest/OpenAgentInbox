import { messageFolderSchema } from "./mail-input";
import { paginationSchema, ValidationError } from "@openagentinbox/shared";
import { z } from "zod";
import { AI_PROVIDER_PRESETS, aiProviderPresetIds } from "./ai-provider-presets";

const identifier = z.string().min(1).max(128);

export const searchQuerySchema = paginationSchema.extend({
  query: z.string().trim().min(1).max(300),
  inboxId: identifier.optional(),
  organizationId: identifier.optional(),
  folder: messageFolderSchema.optional(),
  direction: z.enum(["inbound", "outbound"]).optional(),
  labelId: identifier.optional(),
  enhanced_search: z.boolean().default(false),
});
export type SearchInput = z.input<typeof searchQuerySchema>;

export const searchHitSchema = z.object({
  id: identifier, inboxId: identifier, organizationId: identifier, threadId: identifier,
  subject: z.string(), fromAddress: z.string(), fromName: z.string().nullable(),
  subaddress: z.string().nullable(),
  snippet: z.string(), direction: z.enum(["inbound", "outbound"]), score: z.number(),
  messageAt: z.iso.datetime(), createdAt: z.iso.datetime(),
});
export const searchResultSchema = z.object({
  items: z.array(searchHitSchema),
  nextCursor: z.string().nullable(),
  enhancedSearchAvailable: z.boolean(),
  mode: z.enum(["lexical", "hybrid"]),
  engine: z.enum(["bm25", "postgres"]),
  vectorEngine: z.enum(["pgvector", "cosine"]).nullable(),
  rerankerApplied: z.boolean(),
  degradedReason: z.enum(["embedding_not_configured", "embedding_unavailable", "index_not_ready", "reranker_unavailable"]).nullable(),
});
export type SearchResult = z.infer<typeof searchResultSchema>;

const endpoint = z.url({ protocol: /^https?$/ }).max(2048).refine((value) => {
  const url = new URL(value);
  return !url.username && !url.password && !url.search && !url.hash;
}).transform((value) => new URL(value).href);
const apiKey = z.string().min(1).max(4096).regex(/^[!-~]+$/);
const providerFields = {
  endpoint,
  model: z.string().trim().min(1).max(256),
  apiKey: apiKey.nullable().optional(),
  enabled: z.boolean().optional(),
};

export const decisionDriverSchema = z.enum(["systemone", "openai", "gemini"]);
export const aiProviderInputSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...providerFields, kind: z.literal("embedding"),
    driver: z.enum(["openai-compatible", "openai", "google-ai-studio", "cloudflare-workers-ai", "openrouter", "vercel-ai-gateway"]),
    dimensions: z.number().int().min(1).max(4096),
  }),
  z.strictObject({
    ...providerFields, kind: z.literal("reranker"),
    driver: z.enum(["cohere", "jina", "openai-compatible", "cloudflare-workers-ai", "openrouter", "vercel-ai-gateway"]),
  }),
  z.strictObject({
    ...providerFields, kind: z.literal("decision"), driver: decisionDriverSchema,
    endpoint: endpoint.refine(value => value.startsWith("https:")).transform(value => value.replace(/\/+$/, "")).nullable(),
  }),
]);
export type AIProviderInput = z.input<typeof aiProviderInputSchema>;

export const aiProviderCatalogInputSchema = z.strictObject({
  kind: z.enum(["embedding", "reranker", "decision"]),
  provider: z.enum(aiProviderPresetIds),
  baseUrl: z.string().trim().max(2048).optional(),
  customDriver: z.enum(["cohere", "jina", "openai-compatible"]).optional(),
  apiKey: apiKey.trim().optional(),
});
export type AIProviderCatalogInput = z.input<typeof aiProviderCatalogInputSchema>;

export const aiModelSelectionSchema = aiProviderCatalogInputSchema.extend({
  model: z.string().trim().max(256).optional(),
  dimensions: z.number().int().min(1).max(4096).optional(),
}).transform((input, ctx) => {
  const model = input.model || (input.kind === "decision" && AI_PROVIDER_PRESETS[input.provider].kinds.decision?.model);
  if (!model) {
    ctx.addIssue({ code: "custom", path: ["model"], message: "A model is required" });
    return z.NEVER;
  }
  return { ...input, model };
});
export type AIModelSelection = z.input<typeof aiModelSelectionSchema>;

export function parseSearchInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid search configuration or query");
  return parsed.data;
}
