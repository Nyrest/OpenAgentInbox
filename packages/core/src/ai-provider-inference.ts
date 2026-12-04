import { z } from "zod";

type RequestTarget = { endpoint: string; apiKey?: string | null };
type Model = RequestTarget & { driver: string; model: string };
export type AIProviderPost = (
  target: RequestTarget, payload: object, signal?: AbortSignal, headers?: Record<string, string>,
) => Promise<unknown>;

const vector = z.array(z.number()).min(1).max(4096);
const index = z.number().int().nonnegative();
const openAIEmbeddings = z.object({ data: z.array(z.object({ index, embedding: vector })) });
const geminiEmbeddings = z.object({ embeddings: z.array(z.object({ values: vector })) });
const rerankResults = z.object({ results: z.array(z.object({ index, relevance_score: z.number() })) });
const workersAIRerank = z.object({
  success: z.literal(true),
  result: z.object({ response: z.array(z.object({ id: index, score: z.number() })) }),
});

export async function requestEmbeddings(
  model: Model & { dimensions?: number }, inputs: string[], post: AIProviderPost, signal?: AbortSignal,
): Promise<number[][]> {
  let vectors: number[][];
  if (model.driver === "google-ai-studio") {
    const modelId = model.model.replace(/^models\//, "");
    if (!/^[a-z0-9_-]+$/i.test(modelId)) throw new Error("Invalid Google embedding model ID");
    const name = `models/${modelId}`;
    const endpoint = `${model.endpoint.replace(/\/$/, "")}/${name}:batchEmbedContents`;
    const response = await post({ endpoint }, {
      requests: inputs.map((text) => ({
        model: name,
        content: { parts: [{ text }] },
        ...(model.dimensions === undefined ? {} : { outputDimensionality: model.dimensions }),
      })),
    }, signal, model.apiKey ? { "x-goog-api-key": model.apiKey } : undefined);
    vectors = geminiEmbeddings.parse(response).embeddings.map(({ values }) => values);
  } else {
    const supportsDimensions = model.driver === "cloudflare-workers-ai"
      // The native 768-dimensional response is selected by omitting the optional reduction.
      ? model.model === "@cf/google/embeddinggemma-2" && model.dimensions !== 768
      : model.driver === "openai-compatible" || /^(?:openai\/)?text-embedding-3-/.test(model.model);
    const response = await post(model, {
      model: model.model, input: inputs, encoding_format: "float",
      ...(supportsDimensions && model.dimensions !== undefined ? { dimensions: model.dimensions } : {}),
    }, signal);
    const ordered = openAIEmbeddings.parse(response).data.sort((a, b) => a.index - b.index);
    if (ordered.some(({ index }, position) => index !== position)) {
      throw new Error("Embedding model returned unexpected indices");
    }
    vectors = ordered.map(({ embedding }) => embedding);
  }
  if (vectors.length !== inputs.length) throw new Error("Embedding model returned an unexpected result count");
  const expectedDimensions = model.dimensions ?? vectors[0]?.length;
  if (vectors.some((embedding) => embedding.length !== expectedDimensions)) {
    throw new Error("Embedding model returned unexpected dimensions");
  }
  return vectors;
}

export async function requestRerank(
  model: Model, query: string, documents: string[], post: AIProviderPost, signal?: AbortSignal,
): Promise<{ index: number; relevance_score: number }[]> {
  let results: { index: number; relevance_score: number }[];
  if (model.driver === "cloudflare-workers-ai") {
    const segments = model.model.split("/");
    if (!/^@[a-z0-9_-]+$/i.test(segments[0] ?? "") || segments.length < 3
      || segments.slice(1).some((segment) => !/^[a-z0-9_-][a-z0-9_.-]*$/i.test(segment))) {
      throw new Error("Invalid Workers AI reranking model ID");
    }
    const endpoint = `${model.endpoint.replace(/\/$/, "")}/${model.model}`;
    const response = await post({ endpoint, apiKey: model.apiKey }, {
      query, contexts: documents.map((text) => ({ text })), top_k: documents.length,
    }, signal);
    results = workersAIRerank.parse(response).result.response.map(({ id, score }) => ({ index: id, relevance_score: score }));
  } else {
    const response = await post(model, {
      model: model.model, query, documents, top_n: documents.length,
      ...(model.driver === "jina" ? { return_documents: false } : {}),
    }, signal);
    results = rerankResults.parse(response).results;
  }
  if (!results.length || results.length > documents.length
    || new Set(results.map(({ index }) => index)).size !== results.length
    || results.some(({ index }) => index >= documents.length)) throw new Error("Reranker returned invalid document indices");
  return results.sort((a, b) => b.relevance_score - a.relevance_score || a.index - b.index);
}
