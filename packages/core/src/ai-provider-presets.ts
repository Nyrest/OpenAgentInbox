import { ValidationError } from "@openagentinbox/shared";

export const aiProviderPresetIds = [
  "openai", "google-ai-studio", "cloudflare-workers-ai", "openrouter", "vercel-ai-gateway", "cohere", "jina", "custom", "systemone", "gemini",
] as const;
export type AIProviderId = typeof aiProviderPresetIds[number];
export type AIProviderKind = "embedding" | "reranker" | "decision";
export type AICustomDriver = "openai-compatible" | "cohere" | "jina";

type Preset = {
  name: string;
  baseUrl: string | null;
  kinds: Partial<Record<AIProviderKind, { model: string; dimensions?: number }>>;
  discoveryAuth: "none" | "required" | "optional";
  requiresApiKey: boolean;
};

export const AI_PROVIDER_PRESETS: Record<AIProviderId, Preset> = {
  systemone: {
    name: "SystemOne", baseUrl: "https://api.typesafe.ai", discoveryAuth: "optional", requiresApiKey: true,
    kinds: { decision: { model: "jev-latest" } },
  },
  gemini: {
    name: "Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta", discoveryAuth: "optional", requiresApiKey: true,
    kinds: { decision: { model: "gemini-decision-2" } },
  },
  openai: {
    name: "OpenAI", baseUrl: "https://api.openai.com/v1", discoveryAuth: "required", requiresApiKey: true,
    kinds: { embedding: { model: "text-embedding-3-small", dimensions: 1536 }, decision: { model: "gpt-6-luna" } },
  },
  "google-ai-studio": {
    name: "Google AI Studio", baseUrl: "https://generativelanguage.googleapis.com/v1beta", discoveryAuth: "required", requiresApiKey: true,
    kinds: { embedding: { model: "gemini-embedding-2", dimensions: 3072 } },
  },
  "cloudflare-workers-ai": {
    name: "Cloudflare Workers AI", baseUrl: null, discoveryAuth: "required", requiresApiKey: true,
    kinds: {
      embedding: { model: "@cf/qwen/qwen3-embedding-0.6b", dimensions: 1024 },
      reranker: { model: "@cf/baai/bge-reranker-base" },
    },
  },
  openrouter: {
    name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", discoveryAuth: "none", requiresApiKey: true,
    kinds: {
      embedding: { model: "openai/text-embedding-3-small", dimensions: 1536 },
      reranker: { model: "cohere/rerank-v3.5" },
    },
  },
  "vercel-ai-gateway": {
    name: "Vercel AI Gateway", baseUrl: "https://ai-gateway.vercel.sh/v1", discoveryAuth: "none", requiresApiKey: true,
    kinds: {
      embedding: { model: "openai/text-embedding-3-small", dimensions: 1536 },
      reranker: { model: "cohere/rerank-v3.5" },
    },
  },
  cohere: {
    name: "Cohere", baseUrl: "https://api.cohere.com/v2", discoveryAuth: "required", requiresApiKey: true,
    kinds: { reranker: { model: "rerank-v5.0-pro" } },
  },
  jina: {
    name: "Jina", baseUrl: "https://api.jina.ai/v1", discoveryAuth: "none", requiresApiKey: true,
    kinds: { reranker: { model: "jina-reranker-v3.5" } },
  },
  custom: {
    name: "Custom", baseUrl: null, discoveryAuth: "optional", requiresApiKey: false,
    kinds: { embedding: { model: "" }, reranker: { model: "" } },
  },
};

function parseBaseUrl(value: string | undefined): URL {
  try {
    if (value && value.length <= 2048) {
      const url = new URL(value);
      if ((url.protocol === "https:" || url.protocol === "http:")
        && !url.username && !url.password && !url.search && !url.hash) return url;
    }
  } catch {
    // Report the field error below.
  }
  throw new ValidationError("Enter a valid AI provider base URL");
}

function cloudflareAccountUrl(value: string | undefined): string {
  const url = parseBaseUrl(value);
  const account = /^\/client\/v4\/accounts\/([a-f0-9]{32})(?:\/ai(?:\/v1(?:\/embeddings)?|\/run)?)?\/?$/i.exec(url.pathname)?.[1];
  if (url.origin !== "https://api.cloudflare.com" || !account) {
    throw new ValidationError("Enter the Cloudflare Workers AI account URL");
  }
  return `${url.origin}/client/v4/accounts/${account.toLowerCase()}/ai`;
}

export function resolveAIProviderEndpoint(
  kind: AIProviderKind, provider: AIProviderId, baseUrl?: string, customDriver?: AICustomDriver,
): string {
  const preset = AI_PROVIDER_PRESETS[provider];
  if (!preset.kinds[kind]) throw new ValidationError("The AI provider does not support this feature");
  if (kind === "decision") {
    const url = parseBaseUrl(baseUrl || preset.baseUrl!);
    if (url.protocol !== "https:") throw new ValidationError("Decision models require HTTPS");
    return url.href.replace(/\/+$/, "");
  }
  const suffix = kind === "embedding" ? "/embeddings" : "/rerank";
  if (provider === "cloudflare-workers-ai") {
    return `${cloudflareAccountUrl(baseUrl)}${kind === "embedding" ? "/v1/embeddings" : "/run"}`;
  }
  if (provider === "google-ai-studio") return preset.baseUrl!;
  if (provider === "vercel-ai-gateway" && kind === "reranker") return "https://ai-gateway.vercel.sh/v2/rerank";
  if (provider !== "custom") return `${preset.baseUrl}${suffix}`;

  const url = parseBaseUrl(baseUrl);
  const path = url.pathname.replace(/\/+$/, "");
  const version = customDriver === "cohere" && kind === "reranker" ? "/v2" : "/v1";
  url.pathname = path.endsWith(suffix) ? path : `${path || version}${suffix}`;
  return url.href;
}

export function getAIProviderBaseUrl(provider: AIProviderId, endpoint: string): string | undefined {
  if (provider === "cloudflare-workers-ai") return cloudflareAccountUrl(endpoint);
  if (provider === "custom") return endpoint;
  return undefined;
}
