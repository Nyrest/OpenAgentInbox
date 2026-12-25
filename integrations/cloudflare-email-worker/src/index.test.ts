import { expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import worker, { createEmailWorker } from "./index";

const endpoint = "https://inbox.example.com/webhooks/providers/provider-example";
const secret = "interoperability-fixture-signing-secret";
const raw = Buffer.concat([
  Buffer.from("From: sender@example.net\r\nTo: mail@example.com\r\nSubject: Test message\r\n"
    + "Content-Type: application/octet-stream\r\nContent-Transfer-Encoding: binary\r\n\r\n"),
  Buffer.from([0, 0xff, 0xa1, 10]),
]);
const env = { OAI_WEBHOOK_URL: endpoint, OAI_WEBHOOK_SECRET: secret };
const adapter = new URL("../../../packages/providers/src/cloudflare.ts", import.meta.url);

function email(to = "mail@example.com", rawSize = raw.byteLength) {
  const rejected: string[] = [];
  return {
    from: "sender@example.net", to, rawSize, rejected,
    raw: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(raw.subarray(0, 14));
        controller.enqueue(raw.subarray(14));
        controller.close();
      },
    }),
    setReject(reason: string) { rejected.push(reason); },
  };
}

test.skipIf(!(await Bun.file(adapter).exists()))("signs byte-for-byte MIME for the OpenAgentInbox adapter and rejects tampering", async () => {
  const { createCloudflareInbound } = await import(adapter.href) as typeof import("../../../packages/providers/src/cloudflare");
  const receiver = createCloudflareInbound({ webhookSecret: secret });
  const mimeDigest = createHash("sha256").update(raw).digest("hex");
  const source = email();
  let posted = 0;
  await createEmailWorker({
    async fetch(url, init) {
      posted++;
      const request = new Request(url, init);
      const result = await receiver.handleWebhook(request.clone());
      expect(result.messages).toEqual([{
        key: expect.stringMatching(/^cloudflare:/), legacyKey: `cloudflare:${mimeDigest}`,
        previousDelivery: { key: expect.stringMatching(/^cloudflare:/), fingerprint: expect.stringMatching(/^[\da-f]{64}$/) },
        raw, sender: source.from, recipients: [source.to], originalRaw: true,
      }]);
      // Byte-identical retries keep the same key even without a Message-ID.
      expect((await receiver.handleWebhook(request.clone())).messages[0]!.key).toBe(result.messages[0]!.key);
      expect(request.headers.get("content-type")).toBe("message/rfc822");
      expect(request.redirect).toBe("manual");

      const headers = new Headers(request.headers);
      headers.set("x-oai-signature", "0".repeat(64));
      await expect(receiver.handleWebhook(new Request(url, { method: "POST", headers, body: raw })))
        .rejects.toThrow("Invalid provider webhook signature");

      const stamp = "1000000000";
      const staleSignature = createHmac("sha256", secret)
        .update([stamp, source.from, source.to, new URL(url).pathname, mimeDigest].join("\n")).digest("hex");
      headers.set("x-oai-timestamp", stamp);
      headers.set("x-oai-signature", staleSignature);
      await expect(receiver.handleWebhook(new Request(url, { method: "POST", headers, body: raw })))
        .rejects.toThrow("Invalid provider webhook signature");
      return new Response(null, { status: 204 });
    },
  }).email(source, env);
  expect(posted).toBe(1);
  expect(source.rejected).toEqual([]);
});

test("allows exact recipient domains case-insensitively and rejects other domains before posting", async () => {
  let posted = 0;
  const handler = createEmailWorker({ async fetch() { posted++; return new Response(null, { status: 204 }); } });
  const bindings = { ...env, ALLOWED_RECIPIENT_DOMAINS: " Example.COM, example.net " };
  const denied = email("mail@sub.example.com");
  await handler.email(denied, bindings);
  expect(denied.rejected).toEqual(["Recipient domain is not allowed"]);
  expect(posted).toBe(0);
  const accepted = email("Mail@Example.Net");
  await handler.email(accepted, bindings);
  expect(accepted.rejected).toEqual([]);
  expect(posted).toBe(1);
});

test("reuses the signed MIME after HTTP 502 or a network failure within three attempts", async () => {
  const requests: Request[] = [];
  await createEmailWorker({
    async fetch(input, init) {
      requests.push(new Request(input, init));
      if (requests.length === 1) return new Response("temporarily unavailable", { status: 502 });
      if (requests.length === 2) throw new Error("network error");
      return new Response(null, { status: 204 });
    },
  }).email(email(), env);
  expect(requests).toHaveLength(3);
  const signatures = [];
  for (const request of requests) {
    expect(request.headers.get("user-agent")).toBe("Mozilla/5.0 (compatible; OpenAgentInbox-EmailWorker/1.0; +https://github.com/openagentinbox)");
    expect(new Uint8Array(await request.arrayBuffer())).toEqual(new Uint8Array(raw));
    signatures.push(request.headers.get("x-oai-signature"));
  }
  expect(new Set(signatures).size).toBe(1);
});

test("stops after three transient failures and does not retry a terminal HTTP status", async () => {
  for (const [status, expectedCalls] of [[503, 3], [429, 3], [401, 1]] as const) {
    let count = 0;
    const handler = createEmailWorker({ async fetch() { count++; return new Response(null, { status }); } });
    const source = email();
    if (status === 401) {
      await handler.email(source, env);
      expect(source.rejected).toEqual(["Recipient server rejected the message (HTTP 401)"]);
    } else await expect(handler.email(source, env)).rejects.toThrow("OpenAgentInbox did not accept the email");
    expect(count).toBe(expectedCalls);
  }
});

test("retries Cloudflare challenges without bouncing mail", async () => {
  const source = email();
  let attempts = 0;
  const handler = createEmailWorker({ async fetch() {
    attempts++;
    return new Response(null, { status: 403, headers: attempts === 1
      ? { "cf-mitigated": "challenge", "cf-ray": "test-ray" }
      : { server: "cloudflare", "content-type": "text/html; charset=UTF-8" } });
  } });
  await expect(handler.email(source, env)).rejects.toThrow("did not accept");
  expect(attempts).toBe(3);
  expect(source.rejected).toEqual([]);
});

test("rejects oversized advertised lengths and streams without posting", async () => {
  const handler = createEmailWorker({ async fetch() { throw new Error("Unexpected delivery"); } });
  const advertised = email("mail@example.com", 25 * 1024 * 1024 + 1);
  await handler.email(advertised, env);
  expect(advertised.rejected).toEqual(["Message exceeds the allowed size"]);
  const underreported = email("mail@example.com", 15);
  await handler.email(underreported, { ...env, MAX_MESSAGE_BYTES: "25" });
  expect(underreported.rejected).toEqual(["Message exceeds the allowed size"]);
});

test("readiness exposes booleans and validates public HTTPS configuration", async () => {
  for (const path of ["/", "/health"]) {
    const response = worker.fetch(new Request(`https://worker.example.com${path}`), env);
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(JSON.parse(text)).toEqual({ configured: true, webhookConfigured: true, secretConfigured: true });
    expect(text).not.toContain(endpoint);
    expect(text).not.toContain(secret);
  }
  const health = new Request("https://worker.example.com/health");
  for (const url of ["http://127.0.0.1:3000/webhook", `${endpoint}?`, `${endpoint}#`, "https://user:password@inbox.example.com/webhook"]) {
    const invalid = { ...env, OAI_WEBHOOK_URL: url };
    expect(worker.fetch(health, invalid).status).toBe(503);
    await expect(worker.email(email(), invalid)).rejects.toThrow("OpenAgentInbox Worker configuration is invalid");
  }
  expect(worker.fetch(health, { ...env, OAI_WEBHOOK_SECRET: "short" }).status).toBe(503);
  expect(worker.fetch(new Request(health, { method: "POST" }), env).status).toBe(405);
  expect(worker.fetch(new Request("https://worker.example.com/elsewhere"), env).status).toBe(404);
});
