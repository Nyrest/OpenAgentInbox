import { composeMimeBytes } from "@openagentinbox/mail-engine";
import { ValidationError, type DeliveryStatus } from "@openagentinbox/shared";
import { Webhook } from "standardwebhooks";
import { resendSetupRequest } from "./resend-setup";
import {
  address, downloadPinned, emptyWebhook, encodeAttachments, maxMessageBytes, parseObject, ProviderError,
  readBytes, readWebhookBody, recipients, requestJson, required, strings, textField, timestamp,
  WebhookVerificationError, type ProviderOptions,
} from "./common";
import type {
  InboundProvider, InboundProviderCapabilities, OutboundProvider, OutboundProviderCapabilities, ProviderFields, ProviderWebhook, WebhookResult,
} from "./contracts";

const baseUrl = "https://api.resend.com";
const eventStatuses: Record<string, DeliveryStatus> = {
  "email.sent": "accepted",
  "email.delivered": "delivered",
  "email.bounced": "bounced",
  "email.complained": "complained",
  "email.delivery_delayed": "deferred",
  "email.failed": "failed",
  "email.suppressed": "failed",
};

export const resendInboundCapabilities: InboundProviderCapabilities = {
  supportsPush: true, rawMessage: "when_available", supportsRawMime: true,
};

export function resendOutboundCapabilities(fields: ProviderFields): OutboundProviderCapabilities {
  const webhook = Boolean(fields.webhookSecret);
  return {
    supportsDeliveryEvents: webhook, supportsBounceEvents: webhook, supportsComplaintEvents: webhook,
    supportsCustomHeaders: true, supportsAttachments: true, supportsRawMime: false, supportsIdempotency: true,
    supportsTags: true, deliveryTrackingMode: webhook ? "webhook" : "acceptance_only",
  };
}

function api(fields: ProviderFields, options: ProviderOptions) {
  const authorization = `Bearer ${required(fields, "apiKey")}`;
  return (path: string, init: RequestInit = {}, idempotent = false) => requestJson(
    options.fetch ?? fetch,
    baseUrl + path,
    { ...init, headers: { authorization, "content-type": "application/json", ...init.headers } },
    idempotent,
  );
}

function webhookVerifier(secret: string) {
  if (!/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret) || Buffer.from(secret.slice(6), "base64").length < 16) {
    throw new ValidationError("Invalid Resend webhook signing secret");
  }
  const webhook = new Webhook(secret);
  return async (request: Request) => {
    const bytes = await readWebhookBody(request);
    const id = request.headers.get("svix-id") ?? "";
    if (!/^[\w-]{1,200}$/.test(id)) throw new WebhookVerificationError();
    let payload: unknown;
    try {
      payload = webhook.verify(bytes, {
        "webhook-id": id,
        "webhook-timestamp": request.headers.get("svix-timestamp") ?? "",
        "webhook-signature": request.headers.get("svix-signature") ?? "",
      });
    } catch {
      throw new WebhookVerificationError();
    }
    return { id, payload: parseObject(payload) };
  };
}

function addressWithName(value: string) {
  const addr = address(value);
  return { address: addr, name: addr === value ? undefined : value.slice(0, value.indexOf("<")).trim().replace(/^"|"$/g, "") };
}

function structuredHeaders(value: unknown) {
  if (!value) return {};
  // The composer owns transport fields and MIME part headers for reconstructed mail.
  const own = /^(?:from|sender|to|cc|bcc|subject|date|message-id|in-reply-to|references|reply-to|mime-version|return-path|content-.*|resent-.*)$/i;
  return Object.fromEntries(Object.entries(parseObject(value)).filter(([name, field]) =>
    !own.test(name) && /^[a-z\d][a-z\d-]{0,77}$/i.test(name) && typeof field === "string"
    && !/[\x00-\x1f\x7f]/.test(field))) as Record<string, string>;
}

function receiveMessage(call: ReturnType<typeof api>, options: ProviderOptions) {
  const download = options.download ?? ((url: string) => downloadPinned(url, options.resolver));

  async function getAttachments(path: string, emit: boolean) {
    const attachments = [];
    let remaining = maxMessageBytes;
    let after = "";
    while (emit) {
      const body = await call(path + "/attachments?limit=100" + (after ? `&after=${encodeURIComponent(after)}` : ""));
      if (!Array.isArray(body.data)) throw new ProviderError("Resend returned an invalid attachment list", "temporary");
      for (const item of body.data) {
        const entry = parseObject(item);
        const url = textField(entry.download_url);
        if (!url) throw new ProviderError("Resend attachment has no download URL", "temporary");
        const content = await readBytes(await download(url), remaining);
        remaining -= content.length;
        attachments.push({
          filename: textField(entry.filename) ?? "attachment",
          content,
          contentType: textField(entry.content_type) ?? "application/octet-stream",
          cid: textField(entry.content_id),
        });
        if (attachments.length > 300) throw new ValidationError("Resend email has too many attachments");
      }
      if (body.has_more !== true) break;
      const next = textField(parseObject(body.data.at(-1)).id);
      if (!next || next === after) throw new ProviderError("Resend returned invalid attachment pagination", "temporary");
      after = next;
    }
    return attachments;
  }
  return async (payload: Record<string, unknown>): Promise<WebhookResult> => {
    const data = parseObject(payload.data);
    const emailId = textField(data.email_id);
    if (!emailId) throw new ValidationError("Resend event is missing the email ID");
    const path = `/emails/receiving/${encodeURIComponent(emailId)}`;
    const email = await call(path + "?html_format=cid");
    const rawUrl = email.raw && textField(parseObject(email.raw).download_url);
    const sender = textField(email.from) ?? textField(data.from);
    if (!sender) throw new ValidationError("Resend message is missing the sender");
    const envelope = [...strings(data.to), ...strings(data.cc), ...strings(data.bcc)].map(address);
    const base = { key: `resend:${emailId}`, sender: address(sender), recipients: envelope.length ? envelope : undefined };
    if (typeof rawUrl === "string") {
      return { messages: [{ ...base, raw: await download(rawUrl), originalRaw: true }], events: [] };
    }
    const list = (value: unknown) => strings(value).map(addressWithName);
    const headers = email.headers ? parseObject(email.headers) : {};
    const headerValues = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
    const sentAt = [textField(headerValues.date), textField(email.created_at)]
      .map((value) => new Date(value ?? "")).find((date) => Number.isFinite(date.valueOf()));
    const mime = await composeMimeBytes({
      from: addressWithName(sender), to: list(email.to), cc: list(email.cc), bcc: list(email.bcc), keepBcc: true,
      replyTo: list(email.reply_to), subject: typeof email.subject === "string" ? email.subject : "",
      text: typeof email.text === "string" ? email.text : undefined,
      html: typeof email.html === "string" ? email.html : undefined,
      date: sentAt, headers: structuredHeaders(headers), messageId: textField(email.message_id),
      inReplyTo: textField(headerValues["in-reply-to"]), references: textField(headerValues.references)?.split(/\s+/),
      attachments: await getAttachments(path, Array.isArray(email.attachments) && email.attachments.length > 0),
    });
    return { messages: [{ ...base, raw: mime, originalRaw: false }], events: [] };
  };
}

export function createResendWebhook(fields: ProviderFields, options: ProviderOptions = {}): ProviderWebhook {
  const verify = webhookVerifier(required(fields, "webhookSecret"));
  const receive = receiveMessage(api(fields, options), options);
  return {
    async handleWebhook(request) {
      const { payload, id } = await verify(request);
      if (payload.type === "email.received") return receive(payload);
      const type = textField(payload.type);
      if (!type || !Object.hasOwn(eventStatuses, type)) return emptyWebhook();
      const status = eventStatuses[type]!;
      const data = parseObject(payload.data);
      const messageId = textField(data.email_id);
      const recipients = strings(data.to).map(address);
      if (!messageId || recipients.length === 0) throw new ValidationError("Resend event has no message or recipient");
      return { messages: [], events: [{
        id, type, messageId, rfcMessageId: textField(data.message_id), status, recipients,
        occurredAt: timestamp(payload.created_at),
      }] };
    },
  };
}

export function createResendInbound(fields: ProviderFields, options: ProviderOptions = {}): InboundProvider {
  const call = api(fields, options);
  return {
    async testConnection() { await call("/emails/receiving?limit=1"); },
    ...createResendWebhook(fields, options),
  };
}

export function createResendOutbound(fields: ProviderFields, options: ProviderOptions = {}): OutboundProvider {
  const call = api(fields, options);
  return {
    async testConnection() {
      // Resend requires a full-access key for read-only verification.
      const response = await resendSetupRequest(options.fetch ?? fetch, "/domains?limit=1", required(fields, "apiKey"));
      if (!Array.isArray(response.data)) throw new ProviderError("Resend returned an invalid domain list", "temporary");
    },
    async send(message) {
      const result = await call("/emails", {
        method: "POST",
        headers: { "idempotency-key": message.idempotencyKey },
        body: JSON.stringify({
          from: message.from, to: message.to, cc: message.cc, bcc: message.bcc, subject: message.subject,
          reply_to: message.replyTo, text: message.text, html: message.html, headers: message.headers, tags: message.tags,
          attachments: (await encodeAttachments(message, Math.floor(maxMessageBytes * 0.75)))
            .map(({ filename, content, contentType, cid }) => ({ filename, content, content_type: contentType, content_id: cid })),
        }),
      }, true);
      const messageId = textField(result.id);
      if (!messageId) throw new ProviderError("Resend returned no message ID", "temporary");
      return { messageId, accepted: recipients(message).map(address), rejected: [] };
    },
  };
}
