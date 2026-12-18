import { SsrfBlockedError } from "@openagentinbox/shared";
import { pinnedHttpRequest } from "@openagentinbox/shared/pinned-http";
import type { HostResolver } from "@openagentinbox/shared/ssrf";
import { z } from "zod";
import { AI_PROVIDER_PRESETS, resolveAIProviderEndpoint } from "./ai-provider-presets";
import type { AIProviderInput } from "./search-input";

type Config = Extract<AIProviderInput, { kind: "decision" }>;
type Connection = Pick<Config, "driver" | "endpoint" | "apiKey">;
type Options = { request?: typeof pinnedHttpRequest; resolveHostname?: HostResolver };
export type DecisionInput = { input: string; questions: { key: string; instructions: string }[] };
export type DecisionErrorCode = "auth" | "model_not_found" | "rate_limited" | "unreachable" | "invalid_response";
export class DecisionError extends Error {
  constructor(readonly code: DecisionErrorCode) { super(code); }
}

async function request(config: Connection, path: string, options: Options, signal?: AbortSignal, body?: object) {
  const base = resolveAIProviderEndpoint("decision", config.driver, config.endpoint ?? undefined);
  const headers: Record<string, string> = { Accept: "application/json" };
  if (body) headers["Content-Type"] = "application/json";
  if (config.apiKey) {
    if (config.driver === "gemini") headers["x-goog-api-key"] = config.apiKey;
    else headers.Authorization = `Bearer ${config.apiKey}`;
  }
  const response = await (options.request ?? pinnedHttpRequest)(base + path, {
    method: body ? "POST" : "GET", headers, body: JSON.stringify(body), signal,
    resolveHostname: options.resolveHostname, timeoutMs: 20_000, maxResponseBytes: 2 * 1024 * 1024,
  }).catch(error => {
    if (error instanceof SsrfBlockedError) throw error;
    throw new DecisionError("unreachable");
  });
  if (!response.ok) {
    switch (response.status) {
      case 401: case 403: throw new DecisionError("auth");
      case 404: throw new DecisionError("model_not_found");
      case 429: throw new DecisionError("rate_limited");
      default: throw new DecisionError(response.status >= 500 ? "unreachable" : "invalid_response");
    }
  }
  return response.json().catch(() => { throw new DecisionError("invalid_response"); }) as Promise<unknown>;
}

const probability = z.number().min(0).max(1);
const predicates = z.object({ answers: z.array(z.object({
  name: z.string(), type: z.literal("predicate").optional(), probability,
})) });
const nouls = z.object({ answers: z.record(z.string(), z.object({ type: z.literal("noul").optional(), noul: probability })) });

export async function decide(config: Config, { input, questions }: DecisionInput, signal?: AbortSignal, options: Options = {}) {
  const result = new Map<string, number>();
  const { model, driver } = config;
  for (let i = 0; i < questions.length; i += 50) {
    const batch = questions.slice(i, i + 50);
    const openai = driver === "openai";
    const system = driver === "systemone";
    const body = openai
      ? { model, input, questions: batch.map(({ key, instructions }) => ({ type: "predicate", name: key, instructions })) }
      : { model, [system ? "state" : "input"]: input,
        questions: Object.fromEntries(batch.map(({ key, instructions }) => [key, { type: "noul", instructions }])) };
    const json = await request(config, system ? "/v1/systemone" : "/decisions", options, signal, body);
    const answers = new Map<string, number>();
    if (openai) {
      const parsed = predicates.safeParse(json);
      if (!parsed.success || parsed.data.answers.length !== batch.length) throw new DecisionError("invalid_response");
      for (const a of parsed.data.answers) answers.set(a.name, a.probability);
    } else {
      const parsed = nouls.safeParse(json);
      if (!parsed.success) throw new DecisionError("invalid_response");
      for (const [name, answer] of Object.entries(parsed.data.answers)) answers.set(name, answer.noul);
    }
    if (answers.size !== batch.length) throw new DecisionError("invalid_response");
    for (const { key } of batch) {
      const value = answers.get(key);
      if (value === undefined) throw new DecisionError("invalid_response");
      result.set(key, value);
    }
  }
  return result;
}

const id = z.string().min(1).max(256);
const openAIList = z.object({ data: z.array(z.object({ id })) });
const namedList = z.object({
  models: z.array(z.object({ name: id, supportedGenerationMethods: z.array(z.string()).optional() })),
  nextPageToken: z.string().optional(),
});

export async function discoverDecisionModels(config: Connection, signal?: AbortSignal, options: Options = {}) {
  const ids = new Set<string>();
  const { driver } = config;
  let path = driver === "systemone" ? "/v1/models" : "/models";
  try {
    for (let page = 0; page < 10; page++) {
      const data = await request(config, path, options, signal);
      if (driver === "openai") {
        for (const model of openAIList.parse(data).data) ids.add(model.id);
        break;
      }
      const result = namedList.parse(data);
      for (const model of result.models) {
        if (driver === "gemini" && model.supportedGenerationMethods &&
          !model.supportedGenerationMethods.some(method => /decision|decide/i.test(method))) continue;
        ids.add(driver === "gemini" ? model.name.replace(/^models\//, "") : model.name);
      }
      if (driver !== "gemini" || !result.nextPageToken) break;
      path = "/models?pageToken=" + encodeURIComponent(result.nextPageToken);
    }
  } catch (error) {
    if (error instanceof DecisionError && error.code === "auth" && !config.apiKey) return { models: [], needsKey: true };
    if (error instanceof z.ZodError) throw new DecisionError("invalid_response");
    throw error;
  }
  const preferred = AI_PROVIDER_PRESETS[driver].kinds.decision!.model;
  return { models: ids.delete(preferred) ? [preferred, ...ids] : [...ids], needsKey: false };
}
