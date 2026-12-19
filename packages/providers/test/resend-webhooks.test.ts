import { expect, test } from "bun:test";
import { RESEND_WEBHOOK_EVENTS, ResendWebhooksClient } from "../src";

const endpoint = "https://mail.example.com/webhooks/providers/one";
const key = "re_test_account";
const signing_secret = "whsec_" + Buffer.alloc(24, 1).toString("base64");
const hook = { id: "hook", endpoint, events: RESEND_WEBHOOK_EVENTS, status: "enabled" };
const throttled = (headers: HeadersInit) => Response.json({ name: "rate_limit_exceeded", message: "Too many requests" },
  { status: 429, headers });

test("Resend waits for rate-limit reset on list and Retry-After on create, then returns the new signing secret", async () => {
  const calls: number[] = [];
  const client = new ResendWebhooksClient(key, async (url, init) => {
    calls.push(performance.now());
    expect(String(url)).toBe("https://api.resend.com/webhooks");
    if (calls.length === 1) return throttled({ "ratelimit-reset": "1" });
    if (calls.length === 2) return Response.json({ object: "list", data: [], has_more: false });
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ endpoint, events: [
      "email.received", "email.sent", "email.delivered", "email.delivery_delayed",
      "email.bounced", "email.complained", "email.failed", "email.suppressed",
    ] });
    if (calls.length === 3) return throttled({ "retry-after": "1", "ratelimit-reset": "20" });
    return Response.json({ object: "webhook", id: hook.id, signing_secret });
  });
  expect(await client.ensure(endpoint, hook.events)).toEqual({ id: hook.id, signingSecret: signing_secret, created: true });
  expect(calls).toHaveLength(4);
  expect(calls[1]! - calls[0]!).toBeGreaterThanOrEqual(980);
  expect(calls[3]! - calls[2]!).toBeGreaterThanOrEqual(980);
});

test("Resend bounds retries and never retries quota failures or long cooldowns", async () => {
  for (const [response, attempts, problem] of [
    [() => throttled({ "retry-after": "0" }), 3, "rateLimited"],
    [() => throttled({ "retry-after": "60" }), 1, "rateLimited"],
    [() => Response.json({ name: "daily_quota_exceeded", message: "Quota exceeded" }, { status: 429 }), 1, "vendor"],
  ] as const) {
    let calls = 0;
    const client = new ResendWebhooksClient(key, async () => { calls++; return response(); });
    await expect(client.ensure(endpoint, hook.events)).rejects.toMatchObject({ problem });
    expect(calls).toBe(attempts);
  }
});

test("Resend creates a separate webhook if a stale list points at another endpoint or ID", async () => {
  for (const mismatch of [{ endpoint: endpoint + "2" }, { id: "other" }]) {
    const calls: string[] = [];
    const client = new ResendWebhooksClient(key, async (url, init) => {
      const path = new URL(url).pathname;
      calls.push(`${init?.method ?? "GET"} ${path}`);
      if (path === "/webhooks/hook") return Response.json({ ...hook, ...mismatch, events: [], status: "disabled" });
      if (init?.method === "POST") {
        expect(JSON.parse(String(init.body))).toEqual({ endpoint, events: hook.events });
        return Response.json({ object: "webhook", id: "replacement", signing_secret });
      }
      return Response.json({ data: [{ ...hook, events: [], status: "disabled" }] });
    });
    expect(await client.ensure(endpoint, hook.events)).toEqual({ id: "replacement", signingSecret: signing_secret, created: true });
    expect(calls).toEqual(["GET /webhooks", "GET /webhooks/hook", "POST /webhooks"]);
  }
});

test("Resend reuses the next valid match across pages on three successive ensures without any POST", async () => {
  const calls: string[] = [];
  const client = new ResendWebhooksClient(key, async (url, init) => {
    const { pathname, search } = new URL(url);
    calls.push(`${init?.method ?? "GET"} ${pathname}${search}`);
    if (init?.method === "POST") return Response.json({ id: "duplicate", signing_secret });
    if (pathname === "/webhooks" && !search) return Response.json({ data: [{ ...hook, id: "stale" }], has_more: true });
    if (pathname === "/webhooks") return Response.json({ data: [hook, { ...hook, id: "later" }], has_more: false });
    if (pathname === "/webhooks/stale") return Response.json({ ...hook, id: "stale", endpoint: endpoint + "2" });
    return Response.json({ ...hook, signing_secret });
  });
  const results = [];
  for (let i = 0; i < 3; i++) results.push(await client.ensure(endpoint, hook.events));
  expect(calls.filter(call => call.startsWith("POST "))).toHaveLength(0);
  expect(calls).toEqual(Array(3).fill([
    "GET /webhooks", "GET /webhooks?limit=100&after=stale", "GET /webhooks/stale", "GET /webhooks/hook",
  ]).flat());
  expect(results).toEqual(Array(3).fill({ id: hook.id, signingSecret: signing_secret, created: false }));
});

test("Resend creates only once when the first listed match remains deleted", async () => {
  let posts = 0;
  const client = new ResendWebhooksClient(key, async (url, init) => {
    const path = new URL(url).pathname;
    if (init?.method === "POST") {
      posts++;
      return Response.json({ id: hook.id, signing_secret });
    }
    if (path === "/webhooks") return Response.json({ data: [{ ...hook, id: "deleted" }, ...(posts ? [hook] : [])] });
    if (path === "/webhooks/deleted") return Response.json({ name: "not_found" }, { status: 404 });
    return Response.json({ ...hook, signing_secret });
  });
  for (let i = 0; i < 3; i++) {
    expect(await client.ensure(endpoint, hook.events)).toEqual({ id: hook.id, signingSecret: signing_secret, created: i === 0 });
  }
  expect(posts).toBe(1);
});

test("Resend rechecks ownership after a throttled PATCH before retrying", async () => {
  const calls: string[] = [];
  const client = new ResendWebhooksClient(key, async (url, init) => {
    const path = new URL(url).pathname;
    calls.push(`${init?.method ?? "GET"} ${path}`);
    if (init?.method === "PATCH") return throttled({ "retry-after": "0" });
    if (init?.method === "POST") return Response.json({ id: "replacement", signing_secret });
    if (path === "/webhooks") return Response.json({ data: [hook] });
    return Response.json({ ...hook, status: "disabled", endpoint: calls.length === 2 ? endpoint : endpoint + "2" });
  });
  expect(await client.ensure(endpoint, hook.events)).toMatchObject({ id: "replacement", created: true });
  expect(calls).toEqual(["GET /webhooks", "GET /webhooks/hook", "PATCH /webhooks/hook", "GET /webhooks/hook", "POST /webhooks"]);
});

test("Resend rotates only an exact endpoint confirmed by retrieval when the signing secret is missing", async () => {
  const calls: string[] = [];
  const client = new ResendWebhooksClient(key, async (url, init) => {
    const path = new URL(url).pathname;
    calls.push(`${init?.method ?? "GET"} ${path}`);
    if (path === "/webhooks") return Response.json({ data: [{ ...hook, id: "other", endpoint: endpoint + "2" }, hook] });
    if (path === "/webhooks/hook") return Response.json(hook);
    return Response.json({ object: "webhook", id: hook.id, signing_secret });
  });
  expect(await client.ensure(endpoint, hook.events)).toEqual({ id: hook.id, signingSecret: signing_secret, created: false });
  expect(calls).toEqual(["GET /webhooks", "GET /webhooks/hook", "POST /webhooks/hook/signing-secret/rotate"]);
});

test("Resend re-enables a disabled webhook in place and retrieves its secret", async () => {
  const calls: string[] = [];
  const client = new ResendWebhooksClient(key, async (url, init) => {
    const path = new URL(url).pathname;
    calls.push(`${init?.method ?? "GET"} ${path}`);
    if (path === "/webhooks") return Response.json({ data: [hook] });
    if (init?.method === "PATCH") {
      expect(JSON.parse(String(init.body))).toEqual({ status: "enabled" });
      return Response.json({ object: "webhook", id: hook.id });
    }
    return Response.json({ ...hook, status: "disabled", signing_secret });
  });
  expect(await client.ensure(endpoint, hook.events)).toEqual({ id: hook.id, signingSecret: signing_secret, created: false });
  expect(calls).toEqual(["GET /webhooks", "GET /webhooks/hook", "PATCH /webhooks/hook"]);
});
