import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { GetAccountCommand, SendEmailCommand, SESv2Client } from "@aws-sdk/client-sesv2";
import { json } from "node:stream/consumers";
import { Webhook } from "standardwebhooks";
import {
  CloudflareDnsService, createOutboundProvider, createProviderWebhook, generateCloudflareEmailWorker,
  getOutboundCapabilities, ProviderError, WebhookVerificationError,
  type CloudflareDnsRecord, type OutboundMessage, type ProviderFetch,
} from "../src";
import { readBytes, sendJson } from "../src/common";
import { resendSetupRequest } from "../src/resend-setup";

const endpoint = "https://app.example.com/webhooks/providers/test";
const secret = "worker-signature-fixture-longer-than-32";
const resendSecret = "whsec_" + Buffer.alloc(32, 42).toString("base64");
const original = Buffer.from("From: sender@example.com\r\nTo: box@example.com\r\nSubject: Original\r\n\r\nContents.\r\n");
const sized = (bytes: Uint8Array) => ({ size: bytes.length, open: () => bytes });
const message: OutboundMessage = {
  from: "sender@example.com", to: ["box@example.com"], cc: ["cc@example.com"], bcc: ["bcc@example.com"],
  subject: "Original", text: "Contents.", idempotencyKey: "outbox-test-1", raw: sized(original),
};

function signedResend(type: string, data: Record<string, unknown>, valid = true) {
  const now = new Date();
  const payload = JSON.stringify({ type, created_at: now.toISOString(), data });
  const signature = new Webhook(resendSecret).sign("evt_test", now, payload);
  return new Request(endpoint, { method: "POST", body: valid ? payload : payload.replace(type, "email.altered"), headers: {
    "svix-id": "evt_test", "svix-timestamp": String(Math.floor(now.valueOf() / 1000)), "svix-signature": signature,
  } });
}

test("generated Cloudflare Worker transfers raw bytes and authenticates envelope and path", async () => {
  const provider = createProviderWebhook("cloudflare", { webhookSecret: secret })!;
  const script = generateCloudflareEmailWorker({ endpoint });
  const factory = new Function("fetch", script.replace("export default {", "return {")) as
    (fetch: ProviderFetch) => { email(message: { from: string; to: string; raw: ReadableStream }, options: object): Promise<void> };
  let read = false;
  const worker = factory(async (url, init) => {
    const request = new Request(url, init);
    const result = await provider.handleWebhook(request.clone());
    expect(result.messages[0]).toMatchObject({ recipients: ["box@example.com"], sender: "sender@example.com", originalRaw: true });
    expect(Buffer.from(result.messages[0]!.raw as Uint8Array)).toEqual(original);
    const modified = new Request(request, { headers: { ...Object.fromEntries(request.headers), "x-oai-to": "other@example.com" } });
    await expect(provider.handleWebhook(modified)).rejects.toBeInstanceOf(WebhookVerificationError);
    read = true;
    return new Response();
  });
  await worker.email({ from: "sender@example.com", to: "box@example.com", raw: new Blob([original]).stream() }, { OAI_WEBHOOK_SECRET: secret });
  expect(read).toBe(true);
});

// cloudflare@7.5.0 src/resources/email-sending/email-sending.ts (send & sendRaw).
test("Cloudflare sends exact REST bodies for text-only, structured and raw mail", async () => {
  const calls: unknown[] = [];
  const provider = createOutboundProvider("cloudflare", { accountId: "acct", apiToken: "fake" }, {
    fetch: async (url, init) => {
      calls.push([String(url), init?.method, await new Response(init?.body).json()]);
      return Response.json({ success: true, result: {
        message_id: "<cf>", delivered: [], permanent_bounces: [], queued: ["123456@qq.com"], suppressed_recipients: [],
      } });
    },
  });
  const path = "https://api.cloudflare.com/client/v4/accounts/acct/email/sending/";
  const plain = {
    ...message, from: '"Nora Shaw" <test@daokuan.dev>', to: ["123456@qq.com"], cc: [], bcc: [],
    subject: "Hello", text: "Hello", html: "", attachments: [], headers: {},
  };
  await provider.send(plain);
  await provider.send({
    ...message, from: '李华 <sender@example.com>', to: ['"J. \\"Jo\\" Doe" <box@example.com>'],
    cc: ['Team <cc@example.com>'], bcc: ['Archive <bcc@example.com>'], replyTo: ['Support <reply@example.com>'],
    html: "<b>Contents.</b>", headers: { "X-Label": "example", From: "ignored" },
    attachments: [{ filename: "hello.txt", content: sized(Buffer.from("abc")), contentType: "text/plain" }],
  });
  await provider.send({ ...message, from: plain.from, cc: ["Name <cc@example.com>"], replyTo: [message.from, "reply@example.com"] });
  await provider.send({ ...message, text: undefined, html: "" });
  expect(calls).toEqual([
    [path + "send", "POST", {
      from: { address: "test@daokuan.dev", name: "Nora Shaw" }, to: ["123456@qq.com"], subject: "Hello", text: "Hello",
    }],
    [path + "send", "POST", {
      from: { address: "sender@example.com", name: "李华" }, to: [{ address: "box@example.com", name: 'J. "Jo" Doe' }],
      cc: [{ address: "cc@example.com", name: "Team" }], bcc: [{ address: "bcc@example.com", name: "Archive" }],
      reply_to: { address: "reply@example.com", name: "Support" }, subject: "Original", text: "Contents.",
      html: "<b>Contents.</b>", headers: { "X-Label": "example" },
      attachments: [{ content: "YWJj", filename: "hello.txt", type: "text/plain", disposition: "attachment" }],
    }],
    [path + "send_raw", "POST", {
      from: "test@daokuan.dev", recipients: ["box@example.com", "cc@example.com", "bcc@example.com"],
      mime_message: original.toString(),
    }],
    [path + "send_raw", "POST", {
      from: message.from, recipients: ["box@example.com", "cc@example.com", "bcc@example.com"],
      mime_message: original.toString(),
    }],
  ]);
});

test("generated Worker distinguishes Cloudflare challenges from a permanent origin rejection", async () => {
  const script = generateCloudflareEmailWorker({ endpoint });
  const factory = new Function("fetch", "console", script.replace("export default {", "return {"));
  for (const status of [204, 401, 403, 503, 502, null]) {
    const logs: unknown[] = [];
    const rejected: string[] = [];
    const agents: (string | null)[] = [];
    const worker = factory(async (_url: string, init: RequestInit) => {
      agents.push(new Headers(init.headers).get("user-agent"));
      if (!status) throw new Error("network");
      const headers = new Headers();
      if (status === 403) {
        headers.set("cf-mitigated", "challenge");
        headers.set("cf-ray", "test-ray");
      } else if (status === 503) {
        headers.set("server", "cloudflare");
        headers.set("content-type", "text/html; charset=utf-8");
      }
      return new Response(null, { status, headers });
    }, { error: (line: string) => logs.push(JSON.parse(line)) });
    const run = worker.email({ from: message.from, to: message.to[0], rawSize: original.length, raw: new Blob([original]).stream(),
      setReject: (reason: string) => rejected.push(reason) }, { OAI_WEBHOOK_SECRET: secret });
    const retry = status !== 204 && status !== 401;
    if (retry) await expect(run).rejects.toThrow("did not accept");
    else await run;
    expect(agents).toEqual(Array(retry ? 3 : 1).fill("Mozilla/5.0 (compatible; OpenAgentInbox-EmailWorker/1.0; +https://github.com/openagentinbox)"));
    expect(rejected).toEqual(status === 401 ? ["Recipient server rejected the message (HTTP 401)"] : []);
    expect(logs).toEqual(status === 204 ? [] : status === 401 ? [{ event: "webhook_rejected", status }]
      : status === 403 || status === 503 ? [{ event: "webhook_blocked", status,
        mitigated: status === 403 ? "challenge" : null, ray: status === 403 ? "test-ray" : null }]
      : [{ event: "webhook_unavailable", status }]);
  }
});

test("generated Worker rejects oversized/permanent deliveries and retries only transient failures", async () => {
  const script = generateCloudflareEmailWorker({ endpoint });
  for (const [size, replies, rejected] of [
    [25 * 1024 * 1024 + 1, [], true], [original.length, [413], true], [original.length, [0, 503, 204], false],
    [original.length, [429, 500, 503], false],
  ] as const) {
    const pending = [...replies];
    const handler = new Function("fetch", script.replace("export default {", "return {"))(async (_url: string, init: RequestInit) => {
      if (!init.signal) throw new Error("Missing abort signal");
      const status = pending.shift();
      if (!status) throw new Error("network");
      return new Response(null, { status });
    });
    const reasons: string[] = [];
    const run = handler.email({ from: message.from, to: message.to[0], rawSize: size, raw: new Blob([original]).stream(),
      setReject: (reason: string) => reasons.push(reason) }, { OAI_WEBHOOK_SECRET: secret });
    if (replies.at(-1) === 503) await expect(run).rejects.toThrow("did not accept");
    else await run;
    expect(pending).toHaveLength(0);
    expect(reasons).toHaveLength(rejected ? 1 : 0);
  }
});

test("submission limits fail permanently before network calls and count encoded content plus JSON metadata", async () => {
  let calls = 0;
  const options = {
    fetch: async () => { calls++; return Response.json({}) },
    sendSes: async () => { calls++; return {} },
  };
  const fields = { accountId: "acct", apiToken: "test", apiKey: "test", region: "us-east-1", accessKeyId: "id", secretAccessKey: "key" };
  for (const driver of ["cloudflare", "resend", "ses"] as const) {
    const adapter = createOutboundProvider(driver, fields, options);
    await expect(adapter.send({ ...message, bcc: Array.from({ length: 49 }, (_, i) => i + "@example.com") }))
      .rejects.toMatchObject({ outcome: "permanent", responseCode: "recipient_limit" });
  }
  const cf = createOutboundProvider("cloudflare", fields, options);
  await expect(cf.send({ ...message, attachments: Array.from({ length: 33 }, () => ({ filename: "x", content: sized(original) })) }))
    .rejects.toMatchObject({ responseCode: "attachment_limit" });
  const resend = createOutboundProvider("resend", fields, options);
  for (const idempotencyKey of ["", "a".repeat(257)]) {
    await expect(resend.send({ ...message, idempotencyKey })).rejects.toMatchObject({ responseCode: "invalid_idempotency_key" });
  }
  await expect(resend.send({ ...message, tags: [{ name: "bad tag", value: "ok" }] })).rejects.toMatchObject({ responseCode: "invalid_tag" });
  const payload = { text: "こんにちは", attachments: [{ content: Buffer.alloc(90).toString("base64") }] };
  const bytes = Buffer.byteLength(JSON.stringify(payload));
  expect(sendJson(payload, bytes)).toBe(JSON.stringify(payload));
  expect(() => sendJson(payload, bytes - 1)).toThrow(ProviderError);
  expect(calls).toBe(0);
});

test("Cloudflare REST reads recipient delivery evidence and keeps queued separate", async () => {
  const provider = createOutboundProvider("cloudflare", { accountId: "acct", apiToken: "fake" }, {
    fetch: async (url, init) => {
      expect(String(url)).toBe("https://api.cloudflare.com/client/v4/accounts/acct/email/sending/send");
      expect(JSON.parse(String(init?.body))).toMatchObject({ to: message.to, cc: message.cc, bcc: message.bcc, text: "Contents." });
      return Response.json({ success: true, result: {
        message_id: "<cf>", delivered: ["box@example.com"], permanent_bounces: ["cc@example.com"], queued: ["bcc@example.com"],
      } });
    },
  });
  expect(await provider.send(message)).toMatchObject({
    messageIdHeader: "<cf>",
    accepted: ["box@example.com", "bcc@example.com"], rejected: ["cc@example.com"],
    events: [{ status: "delivered", recipients: ["box@example.com"] }, { status: "bounced", recipients: ["cc@example.com"] }],
  });
  expect(getOutboundCapabilities("cloudflare", { transport: "smtp" })).toMatchObject({
    supportsDeliveryEvents: false, deliveryTrackingMode: "acceptance_only",
  });
});

test("Cloudflare filters generated and API-field headers, rejects unsupported fields and returns both send IDs", async () => {
  const calls: string[] = [];
  const provider = createOutboundProvider("cloudflare", { accountId: "acct", apiToken: "fake" }, {
    fetch: async (url, init) => {
      const payload = JSON.parse(await new Response(init?.body).text());
      calls.push(String(url).split("/").at(-1)!);
      if (String(url).endsWith("/send")) {
        expect(payload.headers).toEqual({ "In-Reply-To": "<parent@example.com>", "X-LABEL_2": "example" });
        expect(payload.subject).toBe(message.subject);
      } else expect(payload.mime_message).toBe(original.toString());
      return Response.json({ success: true, result: { message_id: "<provider@example.com>" } });
    },
  });
  const headers = {
    "In-Reply-To": "<parent@example.com>", "X-LABEL_2": "example", "mESSAGE-iD": "<local>", Date: "now",
    From: "ignored", Bcc: "ignored", "Reply-To": "ignored", "Content-type": "ignored", "Arc-Seal": "ignored",
    "TLS-Test": "ignored", "CFBL-Address": "ignored", Subject: "ignored", "DKIM-Signature": "ignored",
  };
  expect((await provider.send({ ...message, headers })).messageIdHeader).toBe("<provider@example.com>");
  expect((await provider.send({ ...message, replyTo: message.to.concat(message.cc!) })).messageIdHeader).toBe("<provider@example.com>");
  for (const [name, value] of [["Sender", "bad"], ["X-Invalid Name", "bad"], ["X-" + "x".repeat(99), "a"], ["X-Test", "é".repeat(1025)]] as const) {
    await expect(provider.send({ ...message, headers: { [name]: value } })).rejects.toMatchObject({
      outcome: "permanent", responseCode: "header_not_allowed",
    });
  }
  expect(calls).toEqual(["send", "send_raw"]);
});

test("Cloudflare structured header limits apply after filtering and count UTF-8 wire bytes", async () => {
  let requests = 0;
  const provider = createOutboundProvider("cloudflare", { accountId: "acct", apiToken: "fake" }, {
    fetch: async () => {
      requests++;
      return Response.json({ success: true, result: { message_id: "<sent@example.com>" } });
    },
  });
  const send = (headers: Record<string, string>) => provider.send({ ...message, headers });
  const names = [
    "In-Reply-To", "References", "Thread-Index", "Thread-Topic", "List-Unsubscribe", "List-Unsubscribe-Post",
    "List-Id", "List-Archive", "List-Help", "List-Owner", "List-Post", "List-Subscribe", "Precedence",
    "Auto-Submitted", "Content-Language", "Keywords", "Comments", "Importance", "Priority", "Sensitivity",
  ];
  const twenty = Object.fromEntries(names.map((name) => [name, "a"]));
  await send({ ...twenty, "X-Extra": "a", Subject: "" });
  const limit = { outcome: "permanent", responseCode: "header_limits" };
  await expect(send({ ...twenty, Organization: "a" })).rejects.toMatchObject(limit);
  for (const name of ["X-Empty", "Comments"]) {
    await expect(send({ [name]: "" })).rejects.toMatchObject({ outcome: "permanent", responseCode: "header_not_allowed" });
  }
  // Each field is 3 + 2 + 2041 + 2 bytes. Eight fields fill 16 KiB exactly.
  const value = "é".repeat(1020) + "a";
  const full = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`X-${i}`, value]));
  await send({ ...full, Date: "ignored" });
  await expect(send({ ...full, "X-0": value + "b" })).rejects.toMatchObject(limit);
  expect(requests).toBe(2);
});

test("Cloudflare distinguishes a restricted recipient plan from retryable REST failures", async () => {
  for (const [status, code, outcome] of [
    [403, 10208, "permanent"], [400, 10205, "permanent"], [403, 10204, "permanent"], [409, 10206, "temporary"],
    [429, 10004, "temporary"], [500, 10002, "temporary"], [503, 10100, "temporary"], [200, 10100, "temporary"],
    [409, null, "temporary"], [429, null, "temporary"], [502, null, "unknown"],
    [503, 10001, "permanent"], [429, 10204, "permanent"], [400, 10002, "temporary"],
  ] as const) {
    const provider = createOutboundProvider("cloudflare", { accountId: "acct", apiToken: "fake" }, {
      fetch: async () => code ? Response.json({ success: false, errors: [{ code }] }, { status }) : new Response("proxy", { status }),
    });
    await expect(provider.send(message)).rejects.toMatchObject({ outcome, responseCode: `cloudflare:${code ?? status}` });
  }
});

test("Cloudflare and SES cannot safely resend after ambiguous gateway or network failures", async () => {
  const fields = { accountId: "acct", apiToken: "fake", accessKeyId: "key", secretAccessKey: "secret", region: "us-east-1" };
  for (const status of [500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 527]) {
    for (const body of ["<html>gateway</html>", '{"errors":[{"code":10002}]}', '{"success":false}']) {
      const cf = createOutboundProvider("cloudflare", fields, { fetch: async () => new Response(body, { status }) });
      await expect(cf.send(message)).rejects.toMatchObject({ outcome: "unknown", responseDetail: expect.any(String) });
    }
    const ses = createOutboundProvider("ses", fields, { sendSes: async () => {
      throw { $metadata: { httpStatusCode: status }, message: "gateway" };
    } });
    await expect(ses.send(message)).rejects.toMatchObject({ outcome: "unknown", responseDetail: expect.any(String) });
  }
  for (const [failure, outcome] of [
    [{ code: "ECONNRESET" }, "unknown"], [{ name: "TimeoutError" }, "unknown"], [{ code: "ETIMEDOUT" }, "unknown"],
    [{ cause: { code: "ENOTFOUND" } }, "temporary"], [{ code: "EAI_AGAIN" }, "temporary"], [{ code: "ECONNREFUSED" }, "temporary"],
  ] as const) {
    const fail = async () => { throw failure; };
    for (const driver of ["cloudflare", "ses"] as const) {
      const provider = createOutboundProvider(driver, fields, { fetch: fail, sendSes: fail });
      await expect(provider.send(message)).rejects.toMatchObject({ outcome, responseDetail: expect.any(String) });
    }
  }
});

test("send errors retain only bounded, redacted vendor details and preserve retry codes", async () => {
  const fields = { accountId: "acct", apiToken: "cf-token", apiKey: "resend-key", webhookSecret: "webhook-secret",
    accessKeyId: "access-key", secretAccessKey: "secret-key", sessionToken: "session-token", region: "us-east-1" };
  const warning = "Address rejected. Contents. <p>Private</p> ";
  const input = { ...message, html: "<p>Private</p>" };
  const cloudflare = createOutboundProvider("cloudflare", fields, {
    fetch: async () => Response.json({ success: false, errors: [
      { code: 10001, message: warning + "cf-token" }, { code: 10202, message: "Invalid MIME" },
    ] }),
  });
  await expect(cloudflare.send(input)).rejects.toMatchObject({
    outcome: "permanent", responseCode: "cloudflare:10001",
    responseDetail: "Address rejected. [redacted] [redacted] [redacted] | 10202: Invalid MIME",
  });
  const raw = createOutboundProvider("cloudflare", fields, {
    fetch: async () => Response.json({ success: false, errors: [
      { code: 10001, message: "Invalid MIME\r\n\r\nPrivate encoded content" },
    ] }, { status: 400 }),
  });
  await expect(raw.send({ ...message, text: undefined })).rejects.toMatchObject({
    outcome: "permanent", responseCode: "cloudflare:10001", responseDetail: "Invalid MIME",
  });
  const resend = createOutboundProvider("resend", fields, {
    fetch: async () => Response.json({ message: warning + "resend-key webhook-secret " + "retry ".repeat(100) }, { status: 429 }),
  });
  await expect(resend.send(input)).rejects.toMatchObject({
    outcome: "temporary", responseCode: "429",
    responseDetail: ("Address rejected. [redacted] [redacted] [redacted] [redacted] " + "retry ".repeat(100)).slice(0, 500),
  });
  const ses = createOutboundProvider("ses", fields, {
    sendSes: async () => { throw { $metadata: { httpStatusCode: 400 }, message: warning + "access-key secret-key session-token" }; },
  });
  await expect(ses.send(input)).rejects.toMatchObject({
    outcome: "permanent", responseCode: "400",
    responseDetail: "Address rejected. [redacted] [redacted] [redacted] [redacted] [redacted]",
  });
});

describe("Resend", () => {
  test("requires the same idempotency scope for ambiguous responses", async () => {
    for (const response of [new Response("unavailable", { status: 503 }), new Response("timeout", { status: 408 }),
      new Response("invalid"), Response.json({})]) {
      const adapter = createOutboundProvider("resend", { apiKey: "fixture" }, { fetch: async () => response });
      await expect(adapter.send(message)).rejects.toMatchObject({ outcome: "temporary", requiresIdempotency: true });
    }
  });
  test("only the documented send-only response passes an outbound connection probe", async () => {
    for (const [status, name, problem] of [[401, "restricted_api_key", "permission"], [401, "validation_error", "invalidCredentials"],
      [403, "restricted_api_key", "invalidCredentials"], [403, "validation_error", "vendor"],
      [403, "email_above_quota", "vendor"], [429, "daily_quota_exceeded", "vendor"]] as const) {
      const fetcher: ProviderFetch = async (_url, init) => {
        expect(new Headers(init?.headers).get("user-agent")).toStartWith("OpenAgentInbox/");
        return Response.json({ name, statusCode: status, message: "test" }, { status });
      };
      const adapter = createOutboundProvider("resend", { apiKey: "fixture" }, { fetch: fetcher });
      if (status === 401 && name === "restricted_api_key") await adapter.testConnection();
      else await expect(adapter.testConnection()).rejects.toMatchObject({ problem, outcome: "permanent" });
      await expect(resendSetupRequest(fetcher, "/emails/receiving", "fixture")).rejects.toMatchObject({ problem });
    }
  });

  test("distinguishes concurrent sends and throttling from conflicts and exhausted quotas", async () => {
    for (const [status, name, outcome] of [[409, "concurrent_idempotent_requests", "temporary"], [409, "invalid_idempotent_request", "permanent"],
      [429, "rate_limit_exceeded", "temporary"], [429, "daily_quota_exceeded", "permanent"], [429, "monthly_quota_exceeded", "permanent"]] as const) {
      const adapter = createOutboundProvider("resend", { apiKey: "fixture" }, {
        fetch: async (_url, init) => {
          expect(JSON.parse(String(init?.body))).not.toHaveProperty("attachments");
          return Response.json({ name, statusCode: status, message: "Rejected fixture" }, { status });
        },
      });
      await expect(adapter.send({ ...message, idempotencyKey: "x".repeat(256) })).rejects.toMatchObject({
        outcome, responseCode: String(status), responseDetail: "Rejected [redacted]",
        requiresIdempotency: name === "concurrent_idempotent_requests",
      });
    }
  });
  test("routes received_for from the signed event or retrieval ahead of visible headers", async () => {
    const provider = createProviderWebhook("resend", { apiKey: "fake", webhookSecret: resendSecret }, {
      fetch: async () => Response.json({ from: message.from, to: message.to, received_for: ["hidden@example.com"], text: "hi" }),
    })!;
    const data = { email_id: "id-1", to: message.to, cc: message.cc };
    const fetched = await provider.handleWebhook(signedResend("email.received", data));
    expect(fetched.messages[0]?.recipients).toEqual(["hidden@example.com"]);
    const signed = await provider.handleWebhook(signedResend("email.received", { ...data, received_for: ["alias@example.com"] }));
    expect(signed.messages[0]?.recipients).toEqual(["alias@example.com"]);
  });
  test("dispatches receipts and delivery events after verifying the same signing secret", async () => {
    let calls = 0;
    const provider = createProviderWebhook("resend", { apiKey: "fake", webhookSecret: resendSecret }, {
      fetch: async (url) => {
        calls++;
        expect(String(url)).toEndWith("/emails/receiving/id-1?html_format=cid");
        return Response.json({ from: message.from, raw: { download_url: "https://download.example.com/raw" } });
      },
      download: async (url) => {
        expect(url).toBe("https://download.example.com/raw");
        return new Blob([original]).stream();
      },
    })!;
    const data = { email_id: "id-1", to: message.to };
    await expect(provider.handleWebhook(signedResend("email.received", data, false))).rejects.toBeInstanceOf(WebhookVerificationError);
    expect(calls).toBe(0);
    const result = await provider.handleWebhook(signedResend("email.received", data));
    expect(result.messages[0]).toMatchObject({ key: "resend:id-1", recipients: message.to, originalRaw: true });
    expect(await readBytes(result.messages[0]!.raw)).toEqual(original);
    const sent = await provider.handleWebhook(signedResend("email.sent", { ...data, message_id: "<sent@example.com>" }));
    expect(sent.events[0]).toMatchObject({ status: "accepted", messageId: "id-1", rfcMessageId: "<sent@example.com>" });
    for (const [name, status] of [
      ["email.delivered", "delivered"], ["email.bounced", "bounced"], ["email.complained", "complained"],
      ["email.delivery_delayed", "deferred"],
    ] as const) {
      const delivery = await provider.handleWebhook(signedResend(name, data));
      expect(delivery).toMatchObject({ messages: [], events: [{ id: "evt_test", messageId: "id-1", status, recipients: message.to }] });
    }
    expect(calls).toBe(1);
  });

  test("reconstructs MIME with attachments when the original is unavailable", async () => {
    const provider = createProviderWebhook("resend", { apiKey: "fake", webhookSecret: resendSecret }, {
      fetch: async (url) => String(url).includes("/attachments?")
        ? Response.json({ data: [{ id: "a1", filename: "note.txt", content_type: "text/plain", download_url: "https://download.example.com/file" }], has_more: false })
        : Response.json({ from: message.from, to: message.to, bcc: ["hidden@example.com"], subject: "Reconstructed", text: "Body",
          headers: { "return-path": "<sender@example.com>", "x-test": "preserved", Date: "Tue, 1 Dec 2026 00:00:00 GMT" },
          raw: null, attachments: [{ id: "a1" }] }),
      download: async () => new Blob(["Test attachment"]).stream(),
    })!;
    const result = await provider.handleWebhook(signedResend("email.received", { email_id: "id-2", to: message.to }));
    const email = (await readBytes(result.messages[0]!.raw)).toString();
    expect(result.messages[0]!.originalRaw).toBe(false);
    expect(email).toContain("Subject: Reconstructed");
    expect(email).toContain("Bcc: hidden@example.com");
    expect(email).toContain("Date: Tue, 01 Dec 2026 00:00:00 +0000");
    expect(email.toLowerCase()).toContain("x-test: preserved");
    expect(email).toContain("note.txt");
    expect(email).toContain(Buffer.from("Test attachment").toString("base64"));
  });

  test("rejects private raw download targets even after a valid signed event", async () => {
    const provider = createProviderWebhook("resend", { apiKey: "fake", webhookSecret: resendSecret }, {
      fetch: async () => Response.json({ from: message.from, raw: { download_url: "https://169.254.169.254/raw" } }),
    })!;
    await expect(provider.handleWebhook(signedResend("email.received", { email_id: "id-1", to: message.to })))
      .rejects.toHaveProperty("code", "ssrf_blocked");
  });

  test("supplies the required render field for attachment-only emails", async () => {
    let body: unknown;
    const provider = createOutboundProvider("resend", { apiKey: "fake" }, {
      fetch: async (_url, init) => {
        body = JSON.parse(await new Response(init?.body).text());
        return Response.json({ id: "send-2" });
      },
    });
    await provider.send({ ...message, text: undefined, attachments: [{ filename: "note.txt", content: sized(Buffer.from("abc")) }] });
    expect(body).toMatchObject({ text: "\r\n", attachments: [{ filename: "note.txt", content: "YWJj" }] });
  });

  test("submits attachments with the API idempotency key", async () => {
    const provider = createOutboundProvider("resend", { apiKey: "fake" }, {
      fetch: async (url, init) => {
        expect(String(url)).toEndWith("/emails");
        expect(new Headers(init?.headers).get("idempotency-key")).toBe(message.idempotencyKey);
        expect(JSON.parse(await new Response(init?.body).text()).attachments).toEqual([{
          filename: "inline.png", content: "AQID", content_type: "image/png", content_id: "cid-1",
        }]);
        return Response.json({ id: "send-1" });
      },
    });
    expect(await provider.send({ ...message, attachments: [{
      filename: "inline.png", content: sized(Uint8Array.of(1, 2, 3)), contentType: "image/png", cid: "cid-1",
    }] })).toMatchObject({ messageId: "send-1", accepted: ["box@example.com", "cc@example.com", "bcc@example.com"] });
  });
});

describe("Amazon SES", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const cert = publicKey.export({ type: "spki", format: "pem" }).toString();
  const region = "us-east-1";
  const topicArn = "arn:aws:sns:us-east-1:123456789012:inbound-events";
  const credentials = { region, accessKeyId: "fixture-key-id", secretAccessKey: "fixture-secret-key" };
  const sns = "https://sns.us-east-1.amazonaws.com";

  function signedSns(payload: Record<string, unknown>, override: Record<string, string> = {}) {
    const envelope: Record<string, string> = {
      Message: JSON.stringify(payload), MessageId: "notification-1", Timestamp: new Date().toISOString(), TopicArn: topicArn,
      Type: "Notification", SigningCertURL: sns + "/SimpleNotificationService-deadbeef.pem", SignatureVersion: "2", ...override,
    };
    const order = envelope.Type === "Notification" ? ["Message", "MessageId", "Timestamp", "TopicArn", "Type"]
      : ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"];
    const content = order.map((key) => `${key}\n${envelope[key]}\n`).join("");
    envelope.Signature = sign("RSA-SHA256", Buffer.from(content), privateKey).toString("base64");
    return new Request(endpoint, { method: "POST", body: JSON.stringify(envelope) });
  }

  test("submits raw and formatted mail using SESv2 and classifies no-response failures as ambiguous", async () => {
    for (const format of ["raw", "formatted"]) {
      const provider = createOutboundProvider("ses", { ...credentials, format }, {
        sendSes: async (command) => {
          if (command instanceof GetAccountCommand) return { SendingEnabled: true };
          expect(command).toBeInstanceOf(SendEmailCommand);
          expect(command.input.Destination?.BccAddresses).toEqual(message.bcc);
          if (format === "raw") {
            const client = new SESv2Client({ region, credentials, requestHandler: { handle: async (request: { body: NodeJS.ReadableStream }) => {
              const payload = await json(request.body) as { Content: { Raw: { Data: string } } };
              expect(Buffer.from(payload.Content.Raw.Data, "base64")).toEqual(original);
              return { response: { statusCode: 200, headers: {}, body: Buffer.from('{"MessageId":"ses-id"}') } };
            } } });
            return client.send(command);
          } else {
            expect(command.input.Content?.Simple?.Body?.Text?.Data).toBe("Contents.");
            expect(command.input.Content?.Simple?.Headers).toEqual([{ Name: "References", Value: "<parent@example.com>" }]);
          }
          return { MessageId: "ses-id" };
        },
      });
      await provider.testConnection();
      const result = await provider.send({
        ...message, headers: { "Message-id": "<local>", DATE: "invalid", References: "<parent@example.com>" },
      });
      expect(result.messageId).toBe("ses-id");
      expect(result.messageIdHeader).toBeUndefined();
    }
    const failed = createOutboundProvider("ses", credentials, { sendSes: async () => { throw new Error("socket closed"); } });
    try {
      await failed.send(message);
      throw new Error("must reject");
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderError);
      expect(error).toHaveProperty("outcome", "unknown");
    }
  });

  test("dispatches signed SNS topics and loads configured S3 receipts or original inline MIME", async () => {
    let fetches = 0;
    const eventsTopicArn = "arn:aws:sns:us-east-1:123456789012:delivery-events";
    const provider = createProviderWebhook("ses", {
      ...credentials, inboundTopicArn: topicArn, eventsTopicArn, inboundBucket: "receipt-bucket", inboundObjectPrefix: "mail/",
    }, {
      fetch: async () => { fetches++; return new Response(cert); },
      getRawObject: async (bucket, key) => {
        expect([bucket, key]).toEqual(["receipt-bucket", "mail/object"]);
        return new Blob([original]).stream();
      },
    })!;
    const payload = {
      notificationType: "Received", mail: { messageId: "sas", source: message.from, destination: message.to },
      receipt: { recipients: message.to, action: { type: "S3", bucketName: "receipt-bucket", objectKey: "mail/object" } },
    };
    await expect(provider.handleWebhook(signedSns(payload, { SigningCertURL: "https://sns.us-east-1.amazonaws.com.bad.test/cert.pem" })))
      .rejects.toBeInstanceOf(WebhookVerificationError);
    await expect(provider.handleWebhook(signedSns(payload, { TopicArn: topicArn + "-unknown" })))
      .rejects.toBeInstanceOf(WebhookVerificationError);
    expect(fetches).toBe(0);
    const altered = await signedSns(payload).json() as Record<string, string>;
    altered.Message = JSON.stringify({ ...payload, receipt: { ...payload.receipt, recipients: ["altered@example.com"] } });
    await expect(provider.handleWebhook(new Request(endpoint, { method: "POST", body: JSON.stringify(altered) })))
      .rejects.toBeInstanceOf(WebhookVerificationError);
    const result = await provider.handleWebhook(signedSns(payload));
    expect(await readBytes(result.messages[0]!.raw)).toEqual(original);
    const inline = await provider.handleWebhook(signedSns({
      ...payload, receipt: { ...payload.receipt, action: { type: "SNS", encoding: "Base64" } }, content: original.toString("base64"),
    }));
    expect(await readBytes(inline.messages[0]!.raw)).toEqual(original);
    const event = { eventType: "Delivery", mail: { messageId: "ses-sent" }, delivery: { recipients: message.to } };
    expect(await provider.handleWebhook(signedSns(event, { TopicArn: eventsTopicArn }))).toMatchObject({
      messages: [], events: [{ status: "delivered", messageId: "ses-sent", recipients: message.to }],
    });
    expect(await provider.handleWebhook(signedSns(event))).toEqual({ messages: [], events: [] });
  });

  test("shared SNS topic handles transient bounces and records the original event time and rejection reason", async () => {
    const provider = createProviderWebhook("ses", { ...credentials, inboundTopicArn: topicArn, eventsTopicArn: topicArn }, {
      fetch: async () => new Response(cert),
    })!;
    const mail = { messageId: "message", destination: message.to, timestamp: "2026-01-01T00:00:00.000Z" };
    const bounce = { bouncedRecipients: [{ emailAddress: message.to[0] }], timestamp: "2026-01-02T00:00:00.000Z" };
    for (const [bounceType, status] of [["Transient", "deferred"], ["Permanent", "bounced"]]) {
      const result = await provider.handleWebhook(signedSns({ eventType: "Bounce", mail, bounce: { ...bounce, bounceType } }));
      expect(result.events[0]).toMatchObject({ status, occurredAt: new Date(bounce.timestamp) });
    }
    const rejected = await provider.handleWebhook(signedSns({ eventType: "Reject", mail, reject: { reason: "Bad content" } }));
    expect(rejected.events[0]).toMatchObject({ status: "failed", reason: "Bad content", occurredAt: new Date(mail.timestamp) });
  });

  test("formatted SES encodes addresses and enforces metadata limits before sending", async () => {
    let calls = 0;
    const adapter = createOutboundProvider("ses", { ...credentials, format: "formatted" }, { sendSes: async command => {
      if (!(command instanceof SendEmailCommand)) throw new Error();
      calls++;
      expect(command.input.FromEmailAddress).toBe("=?UTF-8?B?5bGx55Sw?= <test@xn--bcher-kva.example>");
      expect(command.input.ReplyToAddresses).toEqual(["me@xn--bcher-kva.example"]);
      return { MessageId: "sent" };
    } });
    await adapter.send({ ...message, from: "山田 <test@bücher.example>", replyTo: ["me@bücher.example"] });
    for (const headers of [Object.fromEntries(Array.from({ length: 16 }, (_, i) => ["X-" + i, "header"])),
      { "X-Bad": "bad\ncontent" }, { "X-Field": "a".repeat(990) }, { ["A".repeat(127)]: "ok" }]) {
      await expect(adapter.send({ ...message, headers })).rejects.toMatchObject({ outcome: "permanent", responseCode: "header_limits" });
    }
    await expect(adapter.send({ ...message, attachments: [{ filename: "test", content: sized(original), cid: "x".repeat(79) }] }))
      .rejects.toMatchObject({ responseCode: "attachment_metadata" });
    expect(calls).toBe(1);
  });

  test("the SES SDK makes only one HTTP attempt on an ambiguous failure", async () => {
    for (const reset of [true, false]) {
      let calls = 0;
      const adapter = createOutboundProvider("ses", credentials, { requestHandler: { handle: async (request: { body: NodeJS.ReadableStream }) => {
        await json(request.body);
        calls++;
        if (reset) throw Object.assign(new Error("reset"), { code: "ECONNRESET" });
        return { response: { statusCode: 502, headers: {}, body: Buffer.from("<html>Gateway</html>") } };
      } } });
      await expect(adapter.send(message)).rejects.toMatchObject({ outcome: "unknown", responseDetail: expect.any(String) });
      expect(calls).toBe(1);
    }
  });

  test("SES keeps named exceptions and retries explicit throttling and temporary pauses", async () => {
    for (const name of ["SendingPausedException", "LimitExceededException", "TooManyRequestsException", "Throttling", "ThrottlingException", "MessageRejected"]) {
      const adapter = createOutboundProvider("ses", credentials, { sendSes: async () => {
        throw { name, message: "Rejected", $metadata: { httpStatusCode: 400 } };
      } });
      await expect(adapter.send(message)).rejects.toMatchObject({
        outcome: name === "MessageRejected" ? "permanent" : "temporary", responseDetail: name + ": Rejected",
      });
    }
  });

  test("pins SNS subscription confirmation and uses per-recipient delivery data", async () => {
    let confirmations = 0;
    const provider = createProviderWebhook("ses", { ...credentials, eventsTopicArn: topicArn }, {
      fetch: async () => new Response(cert),
      confirmSubscription: async (arn, token) => {
        expect([arn, token]).toEqual([topicArn, "token"]);
        confirmations++;
      },
    })!;
    const SubscribeURL = sns + "/?" + new URLSearchParams({ Action: "ConfirmSubscription", TopicArn: topicArn, Token: "token" });
    await expect(provider.handleWebhook(signedSns({}, { Type: "SubscriptionConfirmation", Token: "token",
      SubscribeURL: SubscribeURL.replace(sns, "https://attacker.example.com") }))).rejects.toBeInstanceOf(WebhookVerificationError);
    expect(confirmations).toBe(0);
    await provider.handleWebhook(signedSns({}, { Type: "SubscriptionConfirmation", Token: "token", SubscribeURL }));
    expect(confirmations).toBe(1);
    const result = await provider.handleWebhook(signedSns({
      notificationType: "Bounce", mail: { messageId: "ses-id", destination: message.to },
      bounce: { bouncedRecipients: [{ emailAddress: "cc@example.com" }] },
    }));
    expect(result.events[0]).toMatchObject({ status: "bounced", recipients: ["cc@example.com"], messageId: "ses-id" });
  });
});

test("Cloudflare DNS lists parent zones and binds MX/SPF confirmation to the current diff", async () => {
  const name = "mail.example.com";
  const records = [
    { id: "mx-old", type: "MX", name, content: "mx.old.example.com", priority: 10, ttl: 1 },
    { id: "spf-old", type: "TXT", name, content: '"v=spf1 include:old.example.com -all"', ttl: 1 },
    { id: "verification", type: "TXT", name, content: "old-service-proof", ttl: 1 },
    { id: "unrelated", type: "MX", name: "other.example.com", content: "unrelated.example.com", priority: 10, ttl: 1 },
  ];
  const mutations: unknown[] = [];
  const service = new CloudflareDnsService({ apiToken: "cf", confirmationSecret: secret, fetch: async (target, init) => {
    const url = new URL(target);
    if (url.pathname.endsWith("/zones")) {
      return Response.json({ success: true, result: url.searchParams.get("name") === "example.com" ? [{ id: "zone1", name: "example.com" }] : [] });
    }
    if (init?.method === "POST") {
      mutations.push(JSON.parse(String(init.body)));
      return Response.json({ success: true, result: {} });
    }
    return Response.json({ success: true, result: records });
  } });
  expect(await service.findZone(name)).toEqual({ id: "zone1", name: "example.com" });
  const proposed: CloudflareDnsRecord[] = [
    { type: "MX", name, content: "mx.new.example.com", priority: 20 },
    { type: "TXT", name, content: "v=spf1 include:new.example.com -all" },
    { type: "TXT", name, content: "new-service-proof" },
  ];
  const preview = await service.preview("zone1", proposed);
  expect(preview.requiresConfirmation).toBe(true);
  expect(preview.confirmationToken).toBeString();
  expect(preview.changes).toHaveLength(3);
  await expect(service.apply(preview)).rejects.toThrow("explicit confirmation");
  await expect(service.apply(preview, "forged")).rejects.toThrow("explicit confirmation");
  expect(mutations).toHaveLength(0);
  expect(await service.apply(JSON.parse(JSON.stringify(preview)), preview.confirmationToken)).toEqual({ applied: 3 });
  expect(mutations[0]).toMatchObject({ deletes: [], patches: expect.arrayContaining([{ id: "mx-old", ...proposed[0] }, { id: "spf-old", ...proposed[1] }]) });
  records[0]!.content = "mx.changed.example.com";
  await expect(service.apply(preview, preview.confirmationToken)).rejects.toThrow("records changed");
  expect(mutations).toHaveLength(1);

  records.length = 0;
  for (const record of proposed.slice(0, 2)) {
    const addition = await service.preview("zone1", [record]);
    expect(addition.changes).toEqual([{ action: "create", after: record }]);
    expect(addition.requiresConfirmation).toBe(true);
    await expect(service.apply(addition)).rejects.toThrow("explicit confirmation");
  }
  expect(mutations).toHaveLength(1);
});
