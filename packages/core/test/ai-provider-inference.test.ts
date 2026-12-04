import { expect, test } from "bun:test";
import { requestEmbeddings, requestRerank } from "../src/ai-provider-inference";

test("Google batches independent embedding inputs and sends its key only in the vendor header", async () => {
  const signal = new AbortController().signal;
  const model = {
    driver: "google-ai-studio", endpoint: "https://generativelanguage.googleapis.com/v1beta",
    model: "models/gemini-embedding-2", apiKey: "test-key", dimensions: 2,
  };

  expect(await requestEmbeddings(model, ["one", "two"], async (target, body, sentSignal, headers) => {
    expect(target).toEqual({ endpoint: `${model.endpoint}/${model.model}:batchEmbedContents` });
    expect(headers).toEqual({ "x-goog-api-key": "test-key" });
    expect(sentSignal).toBe(signal);
    expect(body).toEqual({ requests: ["one", "two"].map((text) => ({
      model: model.model, content: { parts: [{ text }] }, outputDimensionality: 2,
    })) });
    return { embeddings: [{ values: [1, 2] }, { values: [3, 4] }] };
  }, signal)).toEqual([[1, 2], [3, 4]]);
});

test("compatible embedding responses are ordered by index, and dimension detection omits the size parameter", async () => {
  const model = {
    driver: "openrouter", endpoint: "https://openrouter.ai/api/v1/embeddings", model: "openai/text-embedding-3-small",
  };
  expect(await requestEmbeddings(model, ["one", "two"], async (target, body) => {
    expect(target.endpoint).toBe(model.endpoint);
    expect(body).toEqual({ model: model.model, input: ["one", "two"], encoding_format: "float" });
    return { data: [{ index: 1, embedding: [3, 4] }, { index: 0, embedding: [1, 2] }] };
  })).toEqual([[1, 2], [3, 4]]);

  await expect(requestEmbeddings(model, ["one", "two"], async () => ({
    data: [{ index: 0, embedding: [1, 2] }, { index: 0, embedding: [3, 4] }],
  }))).rejects.toThrow("unexpected indices");
  await expect(requestEmbeddings(model, ["one", "two"], async () => ({
    data: [{ index: 0, embedding: [1, 2] }, { index: 1, embedding: [3] }],
  }))).rejects.toThrow("unexpected dimensions");
});

test("Cloudflare requests natural embedding dimensions and maps native reranking results", async () => {
  const account = "https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/ai";
  const embedding = { driver: "cloudflare-workers-ai", endpoint: `${account}/v1/embeddings`, model: "@cf/baai/bge-m3", dimensions: 2 };
  expect(await requestEmbeddings(embedding, ["one"], async (target, body) => {
    expect(target.endpoint).toBe(embedding.endpoint);
    expect(body).toEqual({ model: embedding.model, input: ["one"], encoding_format: "float" });
    return { data: [{ index: 0, embedding: [1, 2] }] };
  })).toEqual([[1, 2]]);

  const reranker = { driver: embedding.driver, endpoint: `${account}/run`, model: "@cf/baai/bge-reranker-base", apiKey: "test-token" };
  expect(await requestRerank(reranker, "query", ["one", "two"], async (target, body) => {
    expect(target).toEqual({ endpoint: `${reranker.endpoint}/${reranker.model}`, apiKey: "test-token" });
    expect(body).toEqual({ query: "query", contexts: [{ text: "one" }, { text: "two" }], top_k: 2 });
    return { success: true, result: { response: [{ id: 0, score: 0.1 }, { id: 1, score: 0.9 }] } };
  })).toEqual([{ index: 1, relevance_score: 0.9 }, { index: 0, relevance_score: 0.1 }]);
});

test("gateway models with fixed-size embeddings receive no optional dimensions parameter", async () => {
  const model = {
    driver: "openrouter", endpoint: "https://openrouter.ai/api/v1/embeddings",
    model: "amazon/titan-embed-text-v1", dimensions: 2,
  };
  expect(await requestEmbeddings(model, ["one"], async (_, body) => {
    expect(body).not.toHaveProperty("dimensions");
    return { data: [{ index: 0, embedding: [1, 2] }] };
  })).toEqual([[1, 2]]);
});

test("Vercel and OpenRouter reranking use their Cohere-compatible response shape", async () => {
  const gateways = {
    "vercel-ai-gateway": "https://ai-gateway.vercel.sh/v2/rerank",
    openrouter: "https://openrouter.ai/api/v1/rerank",
  };
  for (const [driver, endpoint] of Object.entries(gateways)) {
    const model = { driver, endpoint, model: "cohere/rerank-v3.5", apiKey: "test-key" };
    expect(await requestRerank(model, "query", ["document"], async (target, body) => {
      expect(target.endpoint).toBe(endpoint);
      expect(target.apiKey).toBe("test-key");
      expect(body).toEqual({ model: model.model, query: "query", documents: ["document"], top_n: 1 });
      return { results: [{ index: 0, relevance_score: 0.7 }] };
    })).toEqual([{ index: 0, relevance_score: 0.7 }]);
    await expect(requestRerank(model, "query", ["document"], async () => ({
      results: [{ index: 1, relevance_score: 0.7 }],
    }))).rejects.toThrow("invalid document indices");
  }
});
