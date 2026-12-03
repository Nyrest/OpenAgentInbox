import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { ValidationError } from "@openagentinbox/shared";
import {
  address, emptyWebhook, encodeAttachments, maxMessageBytes, parseObject, ProviderError, readBytes,
  readWebhookBody, recipients, requestJson, required, strings, textField, WebhookVerificationError,
  type ProviderFetch, type ProviderOptions,
} from "./common";
import type { DeliveryEvent, InboundProvider, InboundProviderCapabilities, OutboundProvider, OutboundProviderCapabilities, ProviderFields } from "./contracts";
import { createSmtpProvider, smtpCapabilities } from "./mailbox";

const apiOrigin = "https://api.cloudflare.com/client/v4";
const cfMaxBytes = 25 * 1024 * 1024;
const timestampHeader = "x-oai-timestamp";
const signatureHeader = "x-oai-signature";
const senderHeader = "x-oai-from";
const recipientHeader = "x-oai-to";

export const cloudflareInboundCapabilities: InboundProviderCapabilities = {
  supportsPush: true, supportsPolling: false, rawMessage: "original",
  supportsFolderSync: false, supportsFlagSync: false, supportsIdle: false, supportsUidl: false, supportsRawMime: true,
};

export function cloudflareOutboundCapabilities(fields: ProviderFields): OutboundProviderCapabilities {
  if (fields.transport === "smtp") return smtpCapabilities;
  return { ...smtpCapabilities, supportsDeliveryEvents: true, supportsBounceEvents: true };
}

export async function cloudflareApi(
  apiToken: string, apiPath: string, fetcher: ProviderFetch = fetch, init: RequestInit = {},
) {
  const payload = await requestJson(fetcher, apiOrigin + apiPath, {
    ...init,
    headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
  });
  if (payload.success !== true) throw new ProviderError("Cloudflare API rejected the request", "permanent");
  return payload;
}

export function createCloudflareOutbound(fields: ProviderFields, options: ProviderOptions = {}): OutboundProvider {
  const apiToken = required(fields, "apiToken");
  if (fields.transport === "smtp") {
    return { ...createSmtpProvider({
      host: "smtp.mx.cloudflare.net", port: "465", tls: "implicit", username: "api_token", password: apiToken,
    }, options), driver: "cloudflare" };
  }
  const account = encodeURIComponent(required(fields, "accountId"));
  const path = `/accounts/${account}/email/sending`;
  return {
    driver: "cloudflare",
    capabilities: cloudflareOutboundCapabilities(fields),
    async testConnection() {
      await cloudflareApi(apiToken, path + "/suppressions?per_page=1", options.fetch);
    },
    async send(message) {
      const raw = message.attachments?.some(({ cid }) => !!cid) || (message.replyTo?.length ?? 0) > 1;
      const payload = raw ? {
        from: message.mailFrom ?? address(message.from),
        recipients: recipients(message).map(address),
        mime_message: (await readBytes(message.raw, cfMaxBytes)).toString("utf8"),
      } : {
        from: message.from, to: message.to, cc: message.cc, bcc: message.bcc, subject: message.subject,
        text: message.text, html: message.html, headers: message.headers, reply_to: message.replyTo?.[0],
        attachments: (await encodeAttachments(message, cfMaxBytes)).map(({ content, filename, contentType }) => ({
          content, filename, type: contentType ?? "application/octet-stream", disposition: "attachment",
        })),
      };
      const json = await cloudflareApi(apiToken, path + (raw ? "/send_raw" : "/send"), options.fetch, {
        method: "POST", body: JSON.stringify(payload),
      });
      const result = parseObject(json.result);
      const messageId = textField(result.message_id);
      if (!messageId) throw new ProviderError("Cloudflare returned no message ID", "unknown");
      const groups = [
        ["delivered", strings(result.delivered)],
        ["bounced", strings(result.permanent_bounces)],
        ["failed", strings(result.suppressed_recipients)],
      ] as const;
      const occurredAt = new Date();
      const events: DeliveryEvent[] = groups.filter(([, emails]) => emails.length).map(([status, emails]) => ({
        id: `cloudflare:submission:${messageId}:${status}`,
        messageId, status, recipients: emails, occurredAt, type: `cloudflare.submission.${status}`,
      }));
      return {
        messageId,
        accepted: [...groups[0][1], ...strings(result.queued)],
        rejected: [...groups[1][1], ...groups[2][1]],
        events,
      };
    },
  };
}

function secretFrom(fields: ProviderFields): string {
  const secret = required(fields, "webhookSecret");
  if (Buffer.byteLength(secret) < 32) throw new ValidationError("Cloudflare webhook secret must contain at least 32 bytes");
  return secret;
}

export function createCloudflareInbound(fields: ProviderFields): InboundProvider {
  const secret = secretFrom(fields);
  return {
    driver: "cloudflare",
    capabilities: cloudflareInboundCapabilities,
    async testConnection() {
      // The Worker initiates the connection. A real test email verifies routing.
    },
    async handleWebhook(request) {
      const stamp = request.headers.get(timestampHeader) ?? "";
      const from = request.headers.get(senderHeader) ?? "";
      const to = request.headers.get(recipientHeader) ?? "";
      const signature = request.headers.get(signatureHeader) ?? "";
      if (!/^\d{10}$/.test(stamp) || !/^[\da-f]{64}$/i.test(signature)
        || Math.abs(Date.now() - Number(stamp) * 1000) > 300_000 || !to || to.length > 320 || from.length > 320) {
        throw new WebhookVerificationError();
      }
      const raw = await readWebhookBody(request, maxMessageBytes);
      const digest = createHash("sha256").update(raw).digest("hex");
      const expected = createHmac("sha256", secret)
        .update([stamp, from, to, new URL(request.url).pathname, digest].join("\n")).digest();
      if (!timingSafeEqual(expected, Buffer.from(signature, "hex"))) throw new WebhookVerificationError();
      return { ...emptyWebhook(), messages: [{
        key: `cloudflare:${digest}`, raw, sender: from || undefined, recipients: [to], originalRaw: true,
      }] };
    },
  };
}

export function generateCloudflareEmailWorker(options: { endpoint: string }): string {
  const endpoint = new URL(options.endpoint);
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new ValidationError("Cloudflare Worker endpoint must be an HTTPS webhook URL");
  }
  return `const endpoint = ${JSON.stringify(endpoint.href)};
const encoder = new TextEncoder();
const hex = (value) => Array.from(new Uint8Array(value), (byte) => byte.toString(16).padStart(2, '0')).join('');

export default {
  async email(message, env) {
    const raw = await new Response(message.raw).arrayBuffer();
    const timestamp = String(Math.floor(Date.now() / 1000));
    const digest = hex(await crypto.subtle.digest('SHA-256', raw));
    const key = await crypto.subtle.importKey('raw', encoder.encode(env.OAI_WEBHOOK_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const signed = [timestamp, message.from, message.to, new URL(endpoint).pathname, digest].join('\\n');
    const signature = hex(await crypto.subtle.sign('HMAC', key, encoder.encode(signed)));
    const response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'message/rfc822',
        '${timestampHeader}': timestamp,
        '${senderHeader}': message.from,
        '${recipientHeader}': message.to,
        '${signatureHeader}': signature,
      },
      body: raw,
    });
    if (!response.ok) throw new Error('OpenAgentInbox did not accept the message');
  },
};
`;
}

export function cloudflareEmailWorkerDeployment({ endpoint }: { endpoint: string }) {
  const source = generateCloudflareEmailWorker({ endpoint });
  const webhookUrl = new URL(endpoint).href;
  const wranglerConfig = JSON.stringify({
    $schema: "node_modules/wrangler/config-schema.json",
    name: "openagentinbox-email-worker",
    main: "src/index.ts",
    compatibility_date: "2026-11-30",
    vars: {
      OAI_WEBHOOK_URL: webhookUrl,
      ALLOWED_RECIPIENT_DOMAINS: "",
      MAX_MESSAGE_BYTES: String(cfMaxBytes),
    },
    secrets: { required: ["OAI_WEBHOOK_SECRET"] },
  }, null, 2);
  const quotedUrl = `'${webhookUrl.replaceAll("'", "'\"'\"'")}'`;
  const cliCommands = [
    "cd integrations/cloudflare-email-worker",
    "npm ci",
    `npm run configure -- ${quotedUrl}`,
    "npx wrangler secret put OAI_WEBHOOK_SECRET",
    "npx wrangler deploy",
  ].join("\n");
  return { endpoint: webhookUrl, source, wranglerConfig, cliCommands };
}
