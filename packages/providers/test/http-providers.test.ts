import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { GetAccountCommand, SendEmailCommand } from "@aws-sdk/client-sesv2";
import { Webhook } from "standardwebhooks";
import {
  CloudflareDnsService, createOutboundProvider, createProviderWebhook, generateCloudflareEmailWorker,
  getOutboundCapabilities, ProviderError, WebhookVerificationError,
  type CloudflareDnsRecord, type OutboundMessage, type ProviderFetch,
} from "../src";
import { readBytes } from "../src/common";

const endpoint = "https://app.example.com/webhooks/providers/test";
const secret = "worker-signature-fixture-longer-than-32";
const resendSecret = "whsec_" + Buffer.alloc(32, 42).toString("base64");
const original = Buffer.from("From: sender@example.com\r\nTo: box@example.com\r\nSubject: Original\r\n\r\nContents.\r\n");
const message: OutboundMessage = {
  from: "sender@example.com", to: ["box@example.com"], cc: ["cc@example.com"], bcc: ["bcc@example.com"],
  subject: "Original", text: "Contents.", idempotencyKey: "outbox-test-1", raw: original,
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
    accepted: ["box@example.com", "bcc@example.com"], rejected: ["cc@example.com"],
    events: [{ status: "delivered", recipients: ["box@example.com"] }, { status: "bounced", recipients: ["cc@example.com"] }],
  });
  expect(getOutboundCapabilities("cloudflare", { transport: "smtp" })).toMatchObject({
    supportsDeliveryEvents: false, deliveryTrackingMode: "acceptance_only",
  });
});

describe("Resend", () => {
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

  test("submits attachments with the API idempotency key", async () => {
    const provider = createOutboundProvider("resend", { apiKey: "fake" }, {
      fetch: async (url, init) => {
        expect(String(url)).toEndWith("/emails");
        expect(new Headers(init?.headers).get("idempotency-key")).toBe(message.idempotencyKey);
        expect(JSON.parse(String(init?.body)).attachments).toEqual([{
          filename: "inline.png", content: "AQID", content_type: "image/png", content_id: "cid-1",
        }]);
        return Response.json({ id: "send-1" });
      },
    });
    expect(await provider.send({ ...message, attachments: [{
      filename: "inline.png", content: Uint8Array.of(1, 2, 3), contentType: "image/png", cid: "cid-1",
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
          if (format === "raw") expect(command.input.Content?.Raw?.Data).toEqual(original);
          else expect(command.input.Content?.Simple?.Body?.Text?.Data).toBe("Contents.");
          return { MessageId: "ses-id" };
        },
      });
      await provider.testConnection();
      expect(await provider.send(message)).toMatchObject({ messageId: "ses-id" });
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
