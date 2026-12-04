import { describe, expect, test } from "bun:test";
import type { pinnedHttpRequest } from "@openagentinbox/shared/pinned-http";
import { discoverAIProviderModels } from "../src/ai-provider-catalog";
import { getAIProviderBaseUrl, resolveAIProviderEndpoint } from "../src/ai-provider-presets";

const cloudflareBase = "https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/ai";

describe("AI provider endpoints", () => {
  test("fixes preset destinations and normalizes Cloudflare's account URL", () => {
    expect(resolveAIProviderEndpoint("embedding", "openai", "https://other.example/v1")).toBe("https://api.openai.com/v1/embeddings");
    expect(resolveAIProviderEndpoint("reranker", "vercel-ai-gateway")).toBe("https://ai-gateway.vercel.sh/v2/rerank");
    expect(resolveAIProviderEndpoint("reranker", "cohere", "https://other.example/v1")).toBe("https://api.cohere.com/v2/rerank");
    expect(resolveAIProviderEndpoint("reranker", "jina", "https://other.example/v1")).toBe("https://api.jina.ai/v1/rerank");
    expect(() => resolveAIProviderEndpoint("embedding", "jina")).toThrow("does not support");
    expect(() => resolveAIProviderEndpoint("reranker", "google-ai-studio")).toThrow("does not support");
    expect(resolveAIProviderEndpoint("embedding", "cloudflare-workers-ai", cloudflareBase)).toBe(`${cloudflareBase}/v1/embeddings`);
    expect(resolveAIProviderEndpoint("reranker", "cloudflare-workers-ai", `${cloudflareBase}/v1`)).toBe(`${cloudflareBase}/run`);
    expect(getAIProviderBaseUrl("cloudflare-workers-ai", `${cloudflareBase}/run`)).toBe(cloudflareBase);
    expect(() => resolveAIProviderEndpoint("embedding", "cloudflare-workers-ai", cloudflareBase.replace("api.cloudflare.com", "other.example"))).toThrow("Cloudflare Workers AI account URL");
  });
});

describe("AI provider model discovery", () => {
  test("uses unauthenticated gateway catalogs to list only models for the requested feature", async () => {
    const request: typeof pinnedHttpRequest = async (url, options) => {
      expect(String(url)).toBe("https://ai-gateway.vercel.sh/v1/models");
      expect(options.headers?.Authorization).toBeUndefined();
      return Response.json({ data: [{ id: "language", type: "language" }, { id: "embed", type: "embedding" }, { id: "rerank", name: "Rerank", type: "reranking" }] });
    };
    expect(await discoverAIProviderModels({ kind: "embedding", provider: "vercel-ai-gateway" }, { request })).toEqual([{ id: "embed" }]);
    expect(await discoverAIProviderModels({ kind: "reranker", provider: "vercel-ai-gateway", apiKey: "unused" }, { request })).toEqual([{ id: "rerank", name: "Rerank" }]);
  });

  test("selects the OpenRouter task-specific catalog and excludes incompatible input modalities", async () => {
    const request: typeof pinnedHttpRequest = async (url, options) => {
      expect(String(url)).toBe("https://openrouter.ai/api/v1/rerank/models");
      expect(options.headers?.Authorization).toBeUndefined();
      return Response.json({ data: [
        { id: "text", architecture: { input_modalities: ["text"], output_modalities: ["rerank"] } },
        { id: "image-only", architecture: { input_modalities: ["image"], output_modalities: ["rerank"] } },
      ] });
    };
    expect(await discoverAIProviderModels({ kind: "reranker", provider: "openrouter" }, { request })).toEqual([{ id: "text" }]);
  });

  test("authenticates OpenAI catalog requests and restricts results to embedding models", async () => {
    const request: typeof pinnedHttpRequest = async (url, options) => {
      expect(String(url)).toBe("https://api.openai.com/v1/models");
      expect(options.headers?.Authorization).toBe("Bearer test-key");
      return Response.json({ data: [{ id: "gpt-5" }, { id: "text-embedding-3-small" }] });
    };
    await expect(discoverAIProviderModels({ kind: "embedding", provider: "openai" }, { request })).rejects.toThrow("requires an API key");
    expect(await discoverAIProviderModels({ kind: "embedding", provider: "openai", apiKey: "test-key" }, { request })).toEqual([{ id: "text-embedding-3-small" }]);
  });

  test("paginates Gemini models with the key in a header", async () => {
    const request: typeof pinnedHttpRequest = async (url, options) => {
      const target = new URL(url);
      expect(target.origin + target.pathname).toBe("https://generativelanguage.googleapis.com/v1beta/models");
      expect(target.searchParams.has("key")).toBeFalse();
      expect(options.headers?.["x-goog-api-key"]).toBe("test-key");
      return target.searchParams.get("pageToken") === "next"
        ? Response.json({ models: [{ name: "models/gemini-embedding-2", displayName: "Gemini Embedding 2", supportedGenerationMethods: ["embedContent"] }] })
        : Response.json({ models: [{ name: "models/gemini", supportedGenerationMethods: ["generateContent"] }], nextPageToken: "next" });
    };
    expect(await discoverAIProviderModels({ kind: "embedding", provider: "google-ai-studio", apiKey: "test-key" }, { request }))
      .toEqual([{ id: "gemini-embedding-2", name: "Gemini Embedding 2" }]);
  });

  test("discovers Cloudflare rerank models using the configured account", async () => {
    const request: typeof pinnedHttpRequest = async (url, options) => {
      const target = new URL(url);
      expect(target.origin + target.pathname).toBe(`${cloudflareBase}/models/search`);
      expect(target.searchParams.get("task")).toBe("Text Classification");
      expect(options.headers?.Authorization).toBe("Bearer test-key");
      return Response.json({ success: true, result: [{ name: "@cf/foo/classifier" }, { name: "@cf/baai/bge-reranker-base" }] });
    };
    expect(await discoverAIProviderModels({ kind: "reranker", provider: "cloudflare-workers-ai", baseUrl: `${cloudflareBase}/v1`, apiKey: "test-key" }, { request }))
      .toEqual([{ id: "@cf/baai/bge-reranker-base" }]);
  });

  test("paginates the authenticated Cohere reranker catalog", async () => {
    const request: typeof pinnedHttpRequest = async (url, options) => {
      const target = new URL(url);
      expect(target.origin + target.pathname).toBe("https://api.cohere.com/v1/models");
      expect(target.searchParams.get("endpoint")).toBe("rerank");
      expect(options.headers?.Authorization).toBe("Bearer test-key");
      return target.searchParams.get("page_token") === "next"
        ? Response.json({ models: [{ name: "rerank-v3.5" }] })
        : Response.json({ models: [{ name: "rerank-v5.0-pro" }], next_page_token: "next" });
    };
    await expect(discoverAIProviderModels({ kind: "reranker", provider: "cohere" }, { request })).rejects.toThrow("requires an API key");
    expect(await discoverAIProviderModels({ kind: "reranker", provider: "cohere", apiKey: "test-key" }, { request }))
      .toEqual([{ id: "rerank-v5.0-pro" }, { id: "rerank-v3.5" }]);
  });

  test("loads Jina's public catalog and converts catalog IDs to native reranker IDs", async () => {
    const request: typeof pinnedHttpRequest = async (url, options) => {
      expect(String(url)).toBe("https://api.jina.ai/v1/models");
      expect(options.headers?.Authorization).toBeUndefined();
      return Response.json({ data: [
        { id: "jina-ai/jina-embeddings-v3" },
        { id: "jina-ai/jina-reranker-v3.5" },
        { id: "jina-ai/jina-colbert-v2" },
      ] });
    };
    expect(await discoverAIProviderModels({ kind: "reranker", provider: "jina", apiKey: "unused" }, { request }))
      .toEqual([{ id: "jina-reranker-v3.5" }, { id: "jina-colbert-v2" }]);
  });

  test("passes Custom discovery through the pinned request and uses HTTPS when sending credentials", async () => {
    const resolveHostname = async () => [{ address: "93.184.216.34", family: 4 }];
    const request: typeof pinnedHttpRequest = async (url, options) => {
      expect(String(url)).toBe("https://provider.example/v1/models");
      expect(options.resolveHostname).toBe(resolveHostname);
      expect(options.headers?.Authorization).toBe("Bearer test-key");
      return Response.json({ data: [{ id: "private-model" }] });
    };
    const input = { kind: "embedding", provider: "custom", apiKey: "test-key" } as const;
    expect(await discoverAIProviderModels({ ...input, baseUrl: "https://provider.example/v1/embeddings" }, { request, resolveHostname })).toEqual([{ id: "private-model" }]);
    await expect(discoverAIProviderModels({ ...input, baseUrl: "http://provider.example" }, { request, resolveHostname })).rejects.toThrow("require HTTPS");
  });
});
