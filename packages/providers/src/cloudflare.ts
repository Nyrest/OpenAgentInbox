import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { nodeReadable, parseMime } from "@openagentinbox/mail-engine";
import { ValidationError } from "@openagentinbox/shared";
import { resolveAndValidateHostname } from "@openagentinbox/shared/ssrf";
import { createTransport } from "nodemailer";
import {
  address, emptyWebhook, encodeAttachments, maxMessageBytes, parseObject, ProviderError, readBytes,
  readWebhookBody, recipients, requestJson, required, strings, textField, timeoutMs, WebhookVerificationError,
  type ProviderFetch, type ProviderOptions,
} from "./common";
import type { DeliveryEvent, InboundProvider, InboundProviderCapabilities, OutboundProvider, OutboundProviderCapabilities, ProviderFields } from "./contracts";

const apiOrigin = "https://api.cloudflare.com/client/v4";
const cfMaxBytes = 25 * 1024 * 1024;
const timestampHeader = "x-oai-timestamp";
const signatureHeader = "x-oai-signature";
const senderHeader = "x-oai-from";
const recipientHeader = "x-oai-to";

export const cloudflareInboundCapabilities: InboundProviderCapabilities = {
  supportsPush: true, rawMessage: "original", supportsRawMime: true,
};

export function cloudflareOutboundCapabilities(fields: ProviderFields): OutboundProviderCapabilities {
  const reportsOutcomes = fields.transport !== "smtp";
  return {
    supportsDeliveryEvents: reportsOutcomes, supportsBounceEvents: reportsOutcomes, supportsComplaintEvents: false,
    supportsCustomHeaders: true, supportsAttachments: true, supportsRawMime: true,
    supportsIdempotency: false, supportsTags: false, deliveryTrackingMode: "acceptance_only",
  };
}

function cloudflareRejection(status: number, payload: Record<string, unknown>) {
  const code = Array.isArray(payload.errors) ? payload.errors.find((error) => Number.isInteger(error?.code))?.code : undefined;
  const retry = status === 409 || status === 429 || status >= 500 || code === 10206 || code === 10004 || code === 10100;
  return new ProviderError("Cloudflare API rejected the request", retry ? "temporary" : "permanent", `cloudflare:${code ?? status}`);
}

export async function cloudflareApi(
  apiToken: string, apiPath: string, fetcher: ProviderFetch = fetch, init: RequestInit = {},
) {
  const payload = await requestJson(fetcher, apiOrigin + apiPath, {
    ...init,
    headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
  }, false, cloudflareRejection);
  if (payload.success !== true) throw cloudflareRejection(400, payload);
  return payload;
}

const generatedHeaders = new Set([
  "date", "message-id", "mime-version", "content-type", "content-transfer-encoding", "dkim-signature", "return-path",
  "received", "feedback-id", "from", "to", "cc", "bcc", "subject", "reply-to",
]);
const allowedHeaders = new Set([
  "in-reply-to", "references", "thread-index", "thread-topic", "list-unsubscribe", "list-unsubscribe-post", "list-id",
  "list-archive", "list-help", "list-owner", "list-post", "list-subscribe", "precedence", "auto-submitted",
  "content-language", "keywords", "comments", "importance", "priority", "sensitivity", "organization",
  "require-recipient-valid-since", "expires", "reply-by", "archived-at", "otp-token",
]);

function sendHeaders(headers?: Record<string, string>) {
  if (!headers) return;
  let standardCount = 0;
  let payloadBytes = 0;
  return Object.fromEntries(Object.entries(headers).filter(([name, value]) => {
    const key = name.toLowerCase();
    if (generatedHeaders.has(key) || /^(arc|tls|cfbl)-/.test(key)) return false;
    const standard = allowedHeaders.has(key);
    const valueBytes = Buffer.byteLength(value);
    if ((!standard && !/^x-[a-z0-9_-]+$/i.test(name)) || name.length > 100
      || !valueBytes || valueBytes > 2048 || /[\r\n\0]/.test(value)) {
      throw new ProviderError("Cloudflare does not allow this header", "permanent", "header_not_allowed");
    }
    // https://developers.cloudflare.com/email-service/reference/headers/ counts ": " and CRLF for every retained header.
    if (standard) standardCount++;
    payloadBytes += name.length + 2 + valueBytes + 2;
    if (standardCount > 20 || payloadBytes > 16 * 1024) {
      throw new ProviderError("Cloudflare custom headers exceed the count or size limit", "permanent", "header_limits");
    }
    return true;
  }));
}

export function createCloudflareOutbound(fields: ProviderFields, options: ProviderOptions = {}): OutboundProvider {
  const apiToken = required(fields, "apiToken");
  const account = encodeURIComponent(required(fields, "accountId"));
  if (fields.transport === "smtp") return createCloudflareRelay(apiToken, options);
  const path = `/accounts/${account}/email/sending`;
  return {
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
        text: message.text, html: message.html, headers: sendHeaders(message.headers), reply_to: message.replyTo?.[0],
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
        messageId, messageIdHeader: messageId,
        accepted: [...groups[0][1], ...strings(result.queued)],
        rejected: [...groups[1][1], ...groups[2][1]],
        events,
      };
    },
  };
}

type RelayRecipientError = { recipient?: string; responseCode?: number };

function recipientRejections(errors: RelayRecipientError[] | undefined) {
  return errors?.flatMap(({ recipient, responseCode }) =>
    recipient && responseCode !== undefined ? [{ recipient, responseCode }] : []);
}

function createCloudflareRelay(apiToken: string, options: ProviderOptions): OutboundProvider {
  const hostname = "smtp.mx.cloudflare.net";
  async function client(onData?: () => void) {
    const host = (await resolveAndValidateHostname(hostname, options.resolver))[0]?.address;
    if (!host) throw new ValidationError("Missing Cloudflare relay address");
    return createTransport({
      host, port: 465, secure: true, auth: { user: "api_token", pass: apiToken },
      tls: { servername: hostname, rejectUnauthorized: true },
      connectionTimeout: timeoutMs, greetingTimeout: timeoutMs, socketTimeout: timeoutMs,
      logger: onData ? { debug(details: { tnx?: string }, line?: string) {
        if (details?.tnx === "client" && line === "DATA") onData();
      } } : false,
      transactionLog: Boolean(onData), debug: false, disableFileAccess: true, disableUrlAccess: true,
    });
  }
  return {
    async testConnection() {
      const transport = await client();
      try {
        await transport.verify();
      } catch {
        throw new ProviderError("Cloudflare relay verification failed", "temporary");
      } finally {
        transport.close();
      }
    },
    async send(message) {
      let dataStarted = false;
      const transport = await client(() => { dataStarted = true; });
      try {
        const result = await transport.sendMail({
          envelope: { from: message.mailFrom ?? address(message.from), to: recipients(message).map(address) },
          raw: nodeReadable(message.raw),
        });
        return {
          messageId: result.messageId, accepted: result.accepted.map(String), rejected: result.rejected.map(String),
          recipientRejections: recipientRejections(result.rejectedErrors),
        };
      } catch (error) {
        const details = error as {
          responseCode?: number; code?: string; command?: string;
          rejected?: string[]; rejectedErrors?: RelayRecipientError[];
        };
        if (details.command === "RCPT TO" && details.rejected?.length) {
          return { messageId: "", accepted: [], rejected: details.rejected,
            recipientRejections: recipientRejections(details.rejectedErrors) };
        }
        const responseCode = details.responseCode;
        const ambiguous = dataStarted && (details.command === "CONN" || !responseCode);
        const outcome = ambiguous ? "unknown"
          : responseCode && responseCode >= 500 ? "permanent"
          : details.code === "EAUTH" ? "permanent"
          : responseCode && responseCode >= 400 ? "temporary"
          : details.command && details.command !== "DATA" ? "temporary" : "unknown";
        throw new ProviderError("Cloudflare relay submission failed", outcome, responseCode ? String(responseCode) : details.code);
      } finally {
        transport.close();
      }
    },
  };
}

function secretFrom(fields: ProviderFields): string {
  const secret = required(fields, "webhookSecret");
  if (Buffer.byteLength(secret) < 32) throw new ValidationError("Cloudflare webhook secret must contain at least 32 bytes");
  return secret;
}

export function createCloudflareInbound(fields: ProviderFields, options: ProviderOptions = {}): InboundProvider {
  const secret = secretFrom(fields);
  return {
    async testConnection() {
      const token = required(fields, "apiToken");
      const account = encodeURIComponent(required(fields, "accountId"));
      const worker = fields.workerName;
      const path = `/accounts/${account}/workers/scripts`;
      // Check Worker access. Verifying a route and its webhook still requires a test email.
      await cloudflareApi(token, worker ? `${path}/${encodeURIComponent(worker)}/settings` : path, options.fetch);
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
      // Received headers change on retry. Parse just the signed header block, never an ID in the body.
      const boundary = raw.indexOf("\r\n\r\n");
      const end = boundary >= 0 ? boundary + 4 : raw.indexOf("\n\n") + 2;
      const { messageId } = end > 1 ? await parseMime(raw.subarray(0, end)) : { messageId: null };
      // Without a usable ID only byte-identical replays for this envelope recipient can be recognized.
      const key = createHash("sha256").update(JSON.stringify([to.trim().toLowerCase(), messageId ?? { digest }])).digest("hex");
      return { ...emptyWebhook(), messages: [{
        key: `cloudflare:${key}`, legacyKey: `cloudflare:${digest}`,
        raw, sender: from || undefined, recipients: [to], originalRaw: true,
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
