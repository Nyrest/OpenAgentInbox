import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { rawSource, SendBody } from "./send-body";
import { envelopeFingerprint, mimeContentIdentity } from "@openagentinbox/mail-engine";
import { ValidationError } from "@openagentinbox/shared";
import { resolveAndValidateHostname } from "@openagentinbox/shared/ssrf";
import { createTransport } from "nodemailer";
import {
  address, checkRecipients, checkSize, emptyWebhook, parseObject, ProviderError,
  readWebhookBody, recipients, requestJson, required, sendErrorDetail, strings, textField, timeoutMs, WebhookVerificationError,
  type ProviderFetch, type ProviderOptions,
} from "./common";
import type { DeliveryEvent, InboundProvider, InboundProviderCapabilities, OutboundMessage, OutboundProvider, OutboundProviderCapabilities, ProviderFields } from "./contracts";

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

type SendContext = { message: OutboundMessage; fields: ProviderFields; body: SendBody };

function cloudflareRejection(status: number, payload: Record<string, unknown>, send?: SendContext) {
  const errors = Array.isArray(payload.errors) ? payload.errors : [];
  const code = errors.find((error) => Number.isInteger(error?.code))?.code;
  const definitive = payload.success === false && code !== undefined;
  if (send && !definitive && (status < 400 || status >= 500 || status === 408)) {
    return new ProviderError("Cloudflare submission unconfirmed", send.body.unconfirmed, `cloudflare:${status}`,
      "No definitive Cloudflare submission response");
  }
  const retry = send && definitive ? [10002, 10004, 10100, 10206].includes(code)
    : status === 409 || status === 429 || status >= 500;
  const details: string[] = [];
  if (send) {
    for (const error of errors.slice(0, 10)) {
      const detail = sendErrorDetail(error?.message, send.fields, send.message);
      if (!detail) continue;
      details.push(Number.isInteger(error.code) && error.code !== code ? `${error.code}: ${detail}` : detail);
    }
  }
  return new ProviderError("Cloudflare API rejected the request", retry ? "temporary" : "permanent",
    `cloudflare:${code ?? status}`, details.join(" | ").slice(0, 500) || undefined);
}

export async function cloudflareApi(
  apiToken: string, apiPath: string, fetcher: ProviderFetch = fetch, init: RequestInit = {},
  send?: SendContext,
) {
  const reject = (status: number, body: Record<string, unknown>) => cloudflareRejection(status, body, send);
  const payload = await requestJson(fetcher, apiOrigin + apiPath, {
    ...init,
    headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json", ...init.headers },
  }, false, reject, send?.body);
  if (payload.success !== true) throw reject(send ? 200 : 400, payload);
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
  const retained = Object.entries(headers).filter(([name, value]) => {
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
  });
  return retained.length ? Object.fromEntries(retained) : undefined;
}

// REST address strings are ASCII-only. Keep Unicode display names in the name field.
function sendAddress(value: string) {
  const mailbox = address(value);
  if (mailbox === value) return mailbox;
  const name = value.slice(0, value.lastIndexOf("<")).trim().replace(/^"|"$/g, "").replace(/\\(["\\])/g, "$1");
  return name ? { address: mailbox, name } : mailbox;
}

function checkCloudflareLimits(message: OutboundMessage) {
  checkRecipients(message);
  if ((message.attachments?.length ?? 0) > 32) {
    throw new ProviderError("Too many Cloudflare attachments", "permanent", "attachment_limit", "Maximum 32 attachments per message");
  }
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
      checkCloudflareLimits(message);
      const raw = (message.replyTo?.length ?? 0) > 1
        || (!message.text && !message.html);
      using body = new SendBody(options, message.signal);
      const payload = raw ? {
        from: message.mailFrom ?? address(message.from),
        recipients: recipients(message).map(address),
        mime_message: await body.mime(await rawSource(message.raw), cfMaxBytes),
      } : {
        from: sendAddress(message.from), subject: message.subject,
        to: message.to.length ? message.to.map(sendAddress) : undefined,
        cc: message.cc?.length ? message.cc.map(sendAddress) : undefined,
        bcc: message.bcc?.length ? message.bcc.map(sendAddress) : undefined,
        text: message.text || undefined, html: message.html || undefined, headers: sendHeaders(message.headers),
        reply_to: message.replyTo?.[0] ? sendAddress(message.replyTo[0]) : undefined,
        attachments: message.attachments?.length ? message.attachments.map(({ content, filename, contentType, cid }) => ({
          content: body.base64(content, cfMaxBytes * 0.75), filename, type: contentType ?? "application/octet-stream",
          disposition: cid ? "inline" : "attachment", content_id: cid || undefined,
        })) : undefined,
      };
      const json = await cloudflareApi(apiToken, path + (raw ? "/send_raw" : "/send"), options.fetch, {
        method: "POST", ...body.json(payload, raw ? Infinity : cfMaxBytes),
      }, { fields, message, body });
      body.requireComplete();
      const result = json.result && typeof json.result === "object" && !Array.isArray(json.result) ? parseObject(json.result) : {};
      const messageId = textField(result.message_id);
      if (!messageId) throw new ProviderError("Cloudflare returned no message ID", "unknown", "cloudflare:missing_id", "Missing message ID");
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
  async function client(socketTimeout = timeoutMs, logger?: ReturnType<SendBody["smtp"]>["logger"]) {
    const host = (await resolveAndValidateHostname(hostname, options.resolver))[0]?.address;
    if (!host) throw new ValidationError("Missing Cloudflare relay address");
    return createTransport({
      host, port: 465, secure: true, auth: { user: "api_token", pass: apiToken },
      tls: { servername: hostname, rejectUnauthorized: true },
      connectionTimeout: timeoutMs, greetingTimeout: timeoutMs, socketTimeout, getSocket: options.smtpGetSocket,
      logger: logger ?? false, transactionLog: Boolean(logger), debug: false, disableFileAccess: true, disableUrlAccess: true,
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
      checkCloudflareLimits(message);
      const source = await rawSource(message.raw);
      checkSize(source.size, cfMaxBytes);
      using body = new SendBody(options, message.signal);
      const { raw, logger } = body.smtp(source);
      const transport = await client(body.idleMs, logger).catch(() => {
        // Nothing has been submitted yet, so this must stay retryable.
        raw.destroy();
        throw new ProviderError("Cloudflare relay address unavailable", "temporary", "DNSLookupFailed",
          "Could not resolve the Cloudflare relay to a public address");
      });
      try {
        const result = await transport.sendMail({
          envelope: { from: message.mailFrom ?? address(message.from), to: recipients(message).map(address) },
          raw, signal: body.signal,
        });
        body.requireComplete();
        return {
          messageId: result.messageId, accepted: result.accepted.map(String), rejected: result.rejected.map(String),
          recipientRejections: recipientRejections(result.rejectedErrors),
        };
      } catch (error) {
        if (error instanceof ProviderError) throw error;
        const details = error as {
          responseCode?: number; code?: string; command?: string; response?: string;
          rejected?: string[]; rejectedErrors?: RelayRecipientError[];
        };
        if (details.command === "RCPT TO" && details.rejected?.length) {
          return { messageId: "", accepted: [], rejected: details.rejected,
            recipientRejections: recipientRejections(details.rejectedErrors) };
        }
        const responseCode = details.responseCode;
        if (!responseCode && body.failure) throw body.failure;
        const outcome = details.command === "CONN" && body.unconfirmed === "unknown" ? "unknown"
          : responseCode && responseCode >= 500 ? "permanent"
          : responseCode && responseCode >= 400 ? "temporary"
          : details.code === "EAUTH" ? "permanent" : body.unconfirmed;
        throw new ProviderError("Cloudflare relay submission failed", outcome, responseCode ? String(responseCode) : details.code,
          sendErrorDetail(details.response, { apiToken }, message));
      } finally {
        raw.destroy();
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
      const raw = await readWebhookBody(request, cfMaxBytes);
      const digest = createHash("sha256").update(raw).digest("hex");
      const expected = createHmac("sha256", secret)
        .update([stamp, from, to, new URL(request.url).pathname, digest].join("\n")).digest();
      if (!timingSafeEqual(expected, Buffer.from(signature, "hex"))) throw new WebhookVerificationError();
      const identity = await mimeContentIdentity(raw);
      const recipient = to.trim().toLowerCase();
      const key = envelopeFingerprint(recipient, from, identity.fingerprint);
      const previous = createHash("sha256").update(JSON.stringify([recipient, identity.messageId ?? { digest }])).digest("hex");
      return { ...emptyWebhook(), messages: [{
        key: `cloudflare:${key}`, legacyKey: `cloudflare:${digest}`,
        previousDelivery: { key: `cloudflare:${previous}`, fingerprint: identity.fingerprint },
        raw, sender: from || undefined, recipients: [to], originalRaw: true,
      }] };
    },
  };
}

export const cloudflareWorkerUserAgent = "Mozilla/5.0 (compatible; OpenAgentInbox-EmailWorker/1.0; +https://github.com/openagentinbox)";

const workerTemplate = `const encoder = new TextEncoder();
const userAgent = ${JSON.stringify(cloudflareWorkerUserAgent)};
const hex = (value) => Array.from(new Uint8Array(value), (byte) => byte.toString(16).padStart(2, '0')).join('');

export default {
  async email(message, env) {
    if (message.rawSize > ${cfMaxBytes}) return message.setReject("Message exceeds the allowed size");
    const raw = await new Response(message.raw).arrayBuffer();
    if (raw.byteLength > ${cfMaxBytes}) return message.setReject("Message exceeds the allowed size");
    const timestamp = String(Math.floor(Date.now() / 1000));
    const digest = hex(await crypto.subtle.digest('SHA-256', raw));
    const key = await crypto.subtle.importKey('raw', encoder.encode(env.OAI_WEBHOOK_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const signed = [timestamp, message.from, message.to, new URL(endpoint).pathname, digest].join('\\n');
    const signature = hex(await crypto.subtle.sign('HMAC', key, encoder.encode(signed)));
    const headers = {
      'content-type': 'message/rfc822',
      'user-agent': userAgent,
      '${timestampHeader}': timestamp,
      '${senderHeader}': message.from,
      '${recipientHeader}': message.to,
      '${signatureHeader}': signature,
    };
    let reportedBlock = false;
    for (const delay of [150, 300, 0]) {
      const response = await fetch(endpoint, {
        method: "POST", headers, body: raw, redirect: "manual", signal: AbortSignal.timeout(10000),
      }).catch(() => null);
      await response?.body?.cancel().catch(() => {});
      if (response?.ok) return;
      const status = response?.status ?? null;
      const mitigated = response?.headers.get("cf-mitigated") ?? null;
      const blocked = mitigated !== null || ((status === 403 || status === 503)
        && response?.headers.get("server")?.toLowerCase() === "cloudflare"
        && response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() === "text/html");
      if (blocked) {
        if (!reportedBlock) {
          console.error(JSON.stringify({ event: "webhook_blocked", status, mitigated, ray: response?.headers.get("cf-ray") ?? null }));
          reportedBlock = true;
        }
      } else if (status !== null && status >= 400 && status < 500 && ![408, 425, 429].includes(status)) {
        console.error(JSON.stringify({ event: "webhook_rejected", status }));
        return message.setReject("Recipient server rejected the message (HTTP " + status + ")");
      } else if (!delay) {
        console.error(JSON.stringify({ event: "webhook_unavailable", status }));
      }
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    }
    throw new Error("OpenAgentInbox did not accept the email");
  },
};
`;

function workerDigest(template: string) {
  return createHash("sha256").update(template).digest("hex");
}

export const WORKER_VERSION = workerDigest(workerTemplate);
// Append each released template digest here. Older processes must never replace an unknown release.
export const managedWorkerVersions: readonly string[] = [
  "103373ef138a75b91bad57826601237cb9cf208cccec935b6827686e8a419a7b", // 4cc97d4, no marker
  "17288ec128928bae4393902e347c61cb458fd20925533ae77549d8fb61d32538", // 2101a4e
  "13b8fa073223ec00887f6fdfb94860f8b1416a652f53a4df71f923e43dfa3e9f",
];

export function generateCloudflareEmailWorker(options: { endpoint: string }): string {
  const endpoint = new URL(options.endpoint);
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new ValidationError("Cloudflare Worker endpoint must be an HTTPS webhook URL");
  }
  return `// OpenAgentInbox Worker sha256:${WORKER_VERSION}\nconst endpoint = ${JSON.stringify(endpoint.href)};\n${workerTemplate}`;
}

/** Check both the marker and the actual deployed bytes. Never evaluate remote code. */
export function managedWorkerEndpoint(source: string, providerId: string, storedEndpoint?: string) {
  const header = /^(?:\/\/ OpenAgentInbox Worker sha256:([a-f0-9]{64})\n)?const endpoint = "(https:\/\/[^"\n]+)";\n/.exec(source);
  if (!header) return;
  const digest = workerDigest(source.slice(header[0].length));
  if (header[1] && header[1] !== digest) return;
  if (!managedWorkerVersions.includes(digest)) return;
  const endpoint = header[2]!;
  if (storedEndpoint && endpoint !== storedEndpoint) return;
  if (!URL.canParse(endpoint)) return;
  const url = new URL(endpoint);
  if (url.username || url.password || url.search || url.hash || url.href !== endpoint
    || url.pathname !== "/webhooks/providers/" + encodeURIComponent(providerId)) return;
  return endpoint;
}
