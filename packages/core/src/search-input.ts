import { paginationSchema, ValidationError } from "@openagentinbox/shared";
import { z } from "zod";

const identifier = z.string().min(1).max(128);

export const searchQuerySchema = paginationSchema.extend({
  query: z.string().trim().min(1).max(300),
  inboxId: identifier.optional(),
  organizationId: identifier.optional(),
  direction: z.enum(["inbound", "outbound"]).optional(),
  labelId: identifier.optional(),
  enhanced_search: z.boolean().default(false),
});
export type SearchInput = z.input<typeof searchQuerySchema>;

export const searchHitSchema = z.object({
  id: identifier, inboxId: identifier, organizationId: identifier, threadId: identifier,
  subject: z.string(), fromAddress: z.string(), fromName: z.string().nullable(),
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
const providerFields = {
  endpoint,
  model: z.string().trim().min(1).max(256),
  apiKey: z.string().min(1).max(4096).regex(/^[!-~]+$/).nullable().optional(),
  enabled: z.boolean().optional(),
};

export const aiProviderInputSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...providerFields, kind: z.literal("embedding"), driver: z.literal("openai-compatible"),
    dimensions: z.number().int().min(1).max(4096),
  }),
  z.strictObject({
    ...providerFields, kind: z.literal("reranker"), driver: z.enum(["cohere", "jina", "openai-compatible"]),
  }),
]);
export type AIProviderInput = z.input<typeof aiProviderInputSchema>;

export function parseSearchInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid search configuration or query");
  return parsed.data;
}
