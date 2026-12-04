import { ValidationError } from "@openagentinbox/shared";
import { pinnedHttpRequest } from "@openagentinbox/shared/pinned-http";
import type { HostResolver } from "@openagentinbox/shared/ssrf";
import { z } from "zod";
import { AI_PROVIDER_PRESETS, getAIProviderBaseUrl, resolveAIProviderEndpoint } from "./ai-provider-presets";
import { aiProviderCatalogInputSchema, parseSearchInput, type AIProviderCatalogInput } from "./search-input";

export type AIProviderCatalogModel = { id: string; name?: string };

const modelId = z.string().min(1).max(256);
const modelList = z.object({ data: z.array(z.unknown()) });
const modelItem = z.object({
  id: modelId,
  name: z.string().nullish(),
  type: z.string().optional(),
  architecture: z.object({ input_modalities: z.array(z.string()).optional(), output_modalities: z.array(z.string()).optional() }).nullish(),
  modalities: z.object({ input: z.array(z.string()).optional() }).nullish(),
});
const geminiModelList = z.object({
  models: z.array(z.object({ name: modelId, displayName: z.string().optional(), supportedGenerationMethods: z.array(z.string()).optional() })).default([]),
  nextPageToken: z.string().optional(),
});
const cloudflareModelList = z.object({
  result: z.array(z.object({ name: modelId })),
  success: z.literal(true),
  result_info: z.object({ total_pages: z.number().int().nonnegative().optional(), per_page: z.number().int().positive().optional() }).optional(),
});
const cohereModelList = z.object({ models: z.array(z.object({ name: modelId })), next_page_token: z.string().nullish() });

export async function discoverAIProviderModels(input: AIProviderCatalogInput, options: {
  request?: typeof pinnedHttpRequest; resolveHostname?: HostResolver; signal?: AbortSignal;
} = {}): Promise<AIProviderCatalogModel[]> {
  const { kind, provider, baseUrl, apiKey, customDriver } = parseSearchInput(aiProviderCatalogInputSchema, input);
  const preset = AI_PROVIDER_PRESETS[provider];
  const endpoint = resolveAIProviderEndpoint(kind, provider, baseUrl, customDriver);
  if (preset.discoveryAuth === "required" && !apiKey) throw new ValidationError("The AI provider requires an API key to list models");

  const headers: Record<string, string> = { Accept: "application/json" };
  if (apiKey && preset.discoveryAuth !== "none") {
    if (!endpoint.startsWith("https:")) throw new ValidationError("AI credentials require HTTPS");
    if (provider === "google-ai-studio") headers["x-goog-api-key"] = apiKey;
    else headers.Authorization = `Bearer ${apiKey}`;
  }
  const timeout = AbortSignal.timeout(15_000);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  async function get(url: URL) {
    const response = await (options.request ?? pinnedHttpRequest)(url, {
      method: "GET", headers, resolveHostname: options.resolveHostname, signal, maxResponseBytes: 2 * 1024 * 1024,
    });
    if (!response.ok) throw new Error("AI provider model catalog request failed");
    return response.json() as Promise<unknown>;
  }

  const models: AIProviderCatalogModel[] = [];
  const add = (id: string, name?: string | null) => models.push(name && name !== id ? { id, name } : { id });
  if (provider === "google-ai-studio") {
    const url = new URL(`${endpoint}/models`);
    url.searchParams.set("pageSize", "100");
    for (let page = 0; page < 10; page++) {
      const result = geminiModelList.parse(await get(url));
      for (const model of result.models) {
        if (model.supportedGenerationMethods?.some((method) => method === "embedContent" || method === "batchEmbedContents")) {
          add(model.name.replace(/^models\//, ""), model.displayName);
        }
      }
      if (!result.nextPageToken) break;
      url.searchParams.set("pageToken", result.nextPageToken);
    }
  } else if (provider === "cloudflare-workers-ai") {
    const url = new URL(`${getAIProviderBaseUrl(provider, endpoint)}/models/search`);
    const pageSize = 100;
    url.searchParams.set("per_page", String(pageSize));
    url.searchParams.set("task", kind === "embedding" ? "Text Embeddings" : "Text Classification");
    if (kind === "reranker") url.searchParams.set("search", "rerank");
    for (let page = 1; page <= 10; page++) {
      url.searchParams.set("page", String(page));
      const result = cloudflareModelList.parse(await get(url));
      for (const model of result.result) {
        if (kind === "embedding" || /rerank/i.test(model.name)) add(model.name);
      }
      const totalPages = result.result_info?.total_pages;
      if (totalPages !== undefined ? page >= totalPages : result.result.length < (result.result_info?.per_page ?? pageSize)) break;
    }
  } else {
    const type = kind === "embedding" ? "embedding" : "reranking";
    const output = kind === "embedding" ? "embeddings" : "rerank";
    const url = new URL(provider === "custom" ? endpoint.replace(/\/(embeddings|rerank)$/, "/models")
      : `${preset.baseUrl}${provider === "openrouter" ? `/${output}` : ""}/models`);
    if (provider === "cohere" || (provider === "custom" && customDriver === "cohere" && url.hostname === "api.cohere.com")) {
      url.pathname = "/v1/models";
      url.searchParams.set("endpoint", "rerank");
      url.searchParams.set("page_size", "100");
      for (let page = 0; page < 10; page++) {
        const result = cohereModelList.parse(await get(url));
        for (const model of result.models) add(model.name);
        if (!result.next_page_token) break;
        url.searchParams.set("page_token", result.next_page_token);
      }
    } else {
      for (const entry of modelList.parse(await get(url)).data) {
        const parsed = modelItem.safeParse(entry);
        if (!parsed.success) continue;
        const model = parsed.data;
        if (provider === "jina") {
          const id = model.id.replace(/^jina-ai\//, "");
          if (/^jina-(?:reranker|colbert)-/.test(id)) add(id, model.name);
          continue;
        }
        if (provider === "openai" && !model.id.startsWith("text-embedding-")) continue;
        if (provider === "vercel-ai-gateway" && model.type !== type) continue;
        const inputs = model.architecture?.input_modalities ?? model.modalities?.input;
        if (inputs && !inputs.includes("text")) continue;
        if (model.architecture?.output_modalities && !model.architecture.output_modalities.includes(output)) continue;
        add(model.id, model.name);
      }
    }
  }
  return [...new Map(models.map((model) => [model.id, model])).values()];
}
