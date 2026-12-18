import { expect, test } from "bun:test";
import { decide, discoverDecisionModels } from "../src/ai-decision";
import { AI_PROVIDER_PRESETS } from "../src/ai-provider-presets";

const question = { key: "a", instructions: "Is this a receipt?" };
const input = { input: "Order", questions: [question] };
for (const driver of ["systemone", "openai", "gemini"] as const) {
  const { kinds, baseUrl } = AI_PROVIDER_PRESETS[driver];
  const model = kinds.decision!.model;
  const config = { kind: "decision", driver, model, endpoint: null, apiKey: "sample" } as const;
  const auth: Record<string, string> = driver === "gemini" ? { "x-goog-api-key": "sample" } : { Authorization: "Bearer sample" };
  const answers = (p: unknown) => driver === "openai" ? [{ name: "a", probability: p }] : { a: { noul: p } };
  test(driver + " maps the request and validates every answer", async () => {
    const result = await decide(config, input, undefined, { request: async (url, opts) => {
      expect(url).toBe(baseUrl + (driver === "systemone" ? "/v1/systemone" : "/decisions"));
      expect(opts).toMatchObject({ method: "POST", timeoutMs: 20000, maxResponseBytes: 2097152, headers: auth });
      expect(JSON.parse(opts.body!)).toEqual({
        model, [driver === "systemone" ? "state" : "input"]: input.input,
        questions: driver === "openai" ? [{ name: "a", instructions: question.instructions, type: "predicate" }]
          : { a: { instructions: question.instructions, type: "noul" } },
      });
      return Response.json({ answers: answers(0.7) });
    } });
    expect(result.get("a")).toBe(0.7);
    for (const value of [null, "0.5", -1, 1.1, undefined]) {
      await expect(decide(config, input, undefined, { request: async () => Response.json({ answers: answers(value) }) }))
        .rejects.toMatchObject({ code: "invalid_response" });
    }
    for (const status of [401, 403, 404, 429, 503]) {
      await expect(decide(config, input, undefined, { request: async () => new Response(null, { status }) }))
        .rejects.toMatchObject({ code: status === 404 ? "model_not_found" : status === 429 ? "rate_limited" : status === 503 ? "unreachable" : "auth" });
    }
  });

  test(driver + " discovers public and authenticated catalogs with the default first", async () => {
    const anonymous = { ...config, apiKey: undefined };
    const denied = { request: async () => new Response(null, { status: 403 }) };
    expect(await discoverDecisionModels(anonymous, undefined, denied)).toEqual({ models: [], needsKey: true });
    await expect(discoverDecisionModels(config, undefined, denied)).rejects.toMatchObject({ code: "auth" });
    for (const connection of [config, anonymous]) {
      const result = await discoverDecisionModels(connection, undefined, { request: async (url, opts) => {
        expect(opts.method).toBe("GET");
        expect(opts.headers).toEqual({ Accept: "application/json", ...(connection.apiKey ? auth : {}) });
        if (String(url).endsWith("?pageToken=next")) return Response.json({ models: [{ name: "models/" + model }] });
        expect(url).toBe(baseUrl + (driver === "systemone" ? "/v1/models" : "/models"));
        return Response.json(driver === "openai" ? { data: [{ id: "other" }, { id: model }] }
          : driver === "systemone" ? { models: [{ name: "other" }, { name: model }] }
          : { models: [{ name: "models/other", supportedGenerationMethods: ["createDecision"] },
            { name: "models/excluded", supportedGenerationMethods: ["embedContent"] }], nextPageToken: "next" });
      } });
      expect(result).toEqual({ models: [model, "other"], needsKey: false });
    }
  });
}

test("decision chunks stay within 50 and missing keys are rejected", async () => {
  const config = { kind: "decision", driver: "systemone", model: "jev-latest", endpoint: null } as const;
  const questions = Array.from({ length: 51 }, (_, i) => ({ ...question, key: "k" + i }));
  const sizes: number[] = [];
  const results = await decide(config, { ...input, questions }, undefined, { request: async (_, opts) => {
    const keys = Object.keys(JSON.parse(opts.body!).questions);
    sizes.push(keys.length);
    return Response.json({ answers: Object.fromEntries(keys.map(key => [key, { noul: 0 }])) });
  } });
  expect(sizes).toEqual([50, 1]);
  expect(results.size).toBe(51);
  await expect(decide(config, input, undefined, { request: async () => Response.json({ answers: { b: { noul: 1 } } }) }))
    .rejects.toMatchObject({ code: "invalid_response" });
});
