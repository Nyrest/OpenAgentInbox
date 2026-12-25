import { request } from "node:https";
import { Readable } from "node:stream";
import { MAX_OUTBOUND_RECIPIENTS, nodeReadable } from "@openagentinbox/mail-engine";
import { PayloadTooLargeError, ValidationError } from "@openagentinbox/shared";
import { assertSafeExternalUrl, type HostResolver } from "@openagentinbox/shared/ssrf";
import type { BinarySource, OutboundMessage, ProviderFields, WebhookResult } from "./contracts";

export type ProviderFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;
export type ProviderOptions = {
  fetch?: ProviderFetch;
  resolver?: HostResolver;
  download?: (url: string) => Promise<ReadableStream<Uint8Array>>;
};

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly outcome: "temporary" | "permanent" | "unknown",
    readonly responseCode?: string,
    readonly responseDetail?: string,
    readonly requiresIdempotency = false,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

/** Persist only vendor diagnostic text. Never include the request or the SDK error object. */
export function sendErrorDetail(value: unknown, fields: ProviderFields, message: OutboundMessage) {
  if (typeof value !== "string" || !value.trim()) return;
  // Discard MIME content even if the vendor quoted a different transfer encoding.
  let detail = value.split(/(?:\r?\n){2}|(?:\\r\\n){2}/, 1)[0]!;
  for (const secret of [
    fields.apiToken, fields.apiKey, fields.webhookSecret, fields.accessKeyId, fields.secretAccessKey,
    fields.sessionToken, message.idempotencyKey,
    message.text?.trim(), message.html?.trim(),
  ]) {
    if (!secret) continue;
    if (secret.length > detail.length && secret.includes(detail.trim())) return "[redacted]";
    detail = detail.replaceAll(secret, "[redacted]");
    const escaped = JSON.stringify(secret).slice(1, -1);
    if (escaped !== secret) detail = detail.replaceAll(escaped, "[redacted]");
  }
  return detail
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "[redacted]")
    .replace(/\b(?:bearer|basic)\s+\S+|\b(?:whsec_|re_|cfat_|cfut_)[\w+/-]+=*/gi, "[redacted]")
    .replace(/\b(?:authorization|api[_ -]?(?:key|token)|token|secret|password|mime_message|html|text|body|content)["']?\s*[:=][\s\S]*/i, "[redacted]")
    .replace(/(?:^|\r?\n|\\r\\n)(?:from|to|subject|mime-version|content-type):[\s\S]*/i, "[redacted]")
    .replace(/[A-Za-z0-9+/_=-]{40,}/g, "[redacted]")
    .replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 500) || undefined;
}

export class WebhookVerificationError extends ProviderError {
  constructor() {
    super("Invalid provider webhook signature", "permanent");
    this.name = "WebhookVerificationError";
  }
}

export const emptyWebhook = (): WebhookResult => ({ messages: [], events: [] });
export const maxMessageBytes = 40 * 1024 * 1024;
export const webhookJsonLimit = 512 * 1024;
export const timeoutMs = 15_000;
export const vendorUserAgent = "OpenAgentInbox/0.1.0";
export const outboundLimit = 40_000_000;

export function checkRecipients(message: OutboundMessage) {
  if (message.to.length + (message.cc?.length ?? 0) + (message.bcc?.length ?? 0) > MAX_OUTBOUND_RECIPIENTS) {
    const detail = `Maximum ${MAX_OUTBOUND_RECIPIENTS} recipients per submission`;
    throw new ProviderError(detail, "permanent", "recipient_limit", detail);
  }
}

export function checkSize(bytes: number, limit: number) {
  if (bytes > limit) {
    throw new ProviderError("Message exceeds provider size limit", "permanent", "message_too_large",
      `Encoded message exceeds ${limit} bytes`);
  }
}

export function sendJson(payload: object, limit: number) {
  const body = JSON.stringify(payload);
  checkSize(Buffer.byteLength(body), limit);
  return body;
}

export function normalizedDomain(value: string): string {
  const domain = value.trim().toLowerCase().replace(/\.$/, "");
  if (domain.length > 253 || !/^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z]{2,63}$/.test(domain)) {
    throw new ValidationError("Enter a domain like example.com");
  }
  return domain;
}

export function required(fields: ProviderFields, key: string): string {
  const value = fields[key];
  if (!value?.trim()) throw new ValidationError(`Provider setting ${key} is required`);
  return value;
}

export function recipients(message: OutboundMessage): string[] {
  return [...new Set([...message.to, ...(message.cc ?? []), ...(message.bcc ?? [])])];
}

export function address(value: string): string {
  return value.match(/<([^<>]+)>\s*$/)?.[1] ?? value;
}

export async function readBytes(source: BinarySource, limit = maxMessageBytes, outbound = false): Promise<Buffer> {
  const output: Buffer[] = [];
  let length = 0;
  for await (const chunk of nodeReadable(source)) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += bytes.length;
    if (outbound) checkSize(length, limit);
    if (length > limit) throw new PayloadTooLargeError("Provider message exceeds the byte limit");
    output.push(bytes);
  }
  return Buffer.concat(output, length);
}

export async function readWebhookBody(request: Request, limit = webhookJsonLimit): Promise<Buffer> {
  if (Number(request.headers.get("content-length")) > limit) {
    throw new PayloadTooLargeError("Invalid provider webhook body");
  }
  if (!request.body) throw new ValidationError("Invalid provider webhook body");
  return readBytes(request.body, limit);
}

export function parseObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ValidationError("Invalid provider payload");
  }
  return value as Record<string, unknown>;
}

export function parseJson(value: string): Record<string, unknown> {
  try {
    return parseObject(JSON.parse(value));
  } catch {
    throw new ValidationError("Invalid provider JSON");
  }
}

export function textField(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

export function timestamp(value: unknown): Date {
  const date = new Date(typeof value === "string" ? value : "");
  if (!Number.isFinite(date.valueOf())) throw new ValidationError("Invalid provider event timestamp");
  return date;
}

export async function encodeAttachments(message: OutboundMessage, limit = maxMessageBytes) {
  let remaining = limit;
  const attachments = [];
  for (const attachment of message.attachments ?? []) {
    const body = await readBytes(attachment.content, remaining, true);
    attachments.push({ ...attachment, content: body.toString("base64") });
    remaining -= body.length;
  }
  return attachments;
}

// Only an explicit failure to establish a connection proves the request was never written.
export function connectionFailure(error: unknown, retry?: "read" | "idempotent") {
  let code = "no_response";
  for (let i = 0; i < 4 && error && typeof error === "object"; i++) {
    const cause = error as { code?: string; name?: string; cause?: unknown };
    if (cause.code && ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH",
      "UND_ERR_CONNECT_TIMEOUT", "ConnectionRefused", "DNSLookupFailed"].includes(cause.code)) {
      return new ProviderError("Provider connection failed", "temporary", cause.code, "Could not connect to provider");
    }
    if (cause.name === "TimeoutError" || cause.code === "ETIMEDOUT") code = "timeout";
    if (cause.code === "ECONNRESET") code = "connection_reset";
    error = cause.cause;
  }
  return new ProviderError("Provider connection did not return a response", retry ? "temporary" : "unknown",
    code, "Connection ended before the provider confirmed submission", retry === "idempotent");
}

export async function requestJson(
  fetcher: ProviderFetch, url: string, request: RequestInit = {}, idempotent = false,
  rejection?: (status: number, body: Record<string, unknown>, headers: Headers) => ProviderError,
): Promise<Record<string, unknown>> {
  const method = request.method ?? "GET";
  let response: Response;
  try {
    const headers = new Headers(request.headers);
    headers.set("user-agent", vendorUserAgent);
    response = await fetcher(url, { ...request, headers, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    throw connectionFailure(error, method === "GET" ? "read" : idempotent ? "idempotent" : undefined);
  }
  if (!response.ok) {
    if (rejection) {
      let payload = {};
      try {
        if (response.body) payload = parseJson((await readBytes(response.body, 4 * 1024 * 1024)).toString("utf8"));
      } catch {
        // The adapter decides whether a proxy response proves rejection.
      }
      throw rejection(response.status, payload, response.headers);
    }
    await response.body?.cancel().catch(() => {});
    const outcome = response.status === 429 ? "temporary" : response.status >= 500
      ? method === "GET" || idempotent ? "temporary" : "unknown"
      : "permanent";
    throw new ProviderError("Provider rejected the request", outcome, String(response.status), undefined, idempotent && response.status >= 500);
  }

  try {
    if (!response.body) throw new Error();
    return parseJson((await readBytes(response.body, 4 * 1024 * 1024)).toString("utf8"));
  } catch {
    throw new ProviderError("Provider returned an invalid response", method === "GET" || idempotent ? "temporary" : "unknown",
      String(response.status), "Invalid provider response", idempotent);
  }
}

/** Download only over pinned HTTPS, with no redirects and no provider auth headers. */
export async function downloadPinned(url: string, resolver?: HostResolver): Promise<ReadableStream<Uint8Array>> {
  const target = await assertSafeExternalUrl(url, resolver);
  if (target.url.protocol !== "https:" || (target.url.port && target.url.port !== "443")) {
    throw new ValidationError("Provider download requires HTTPS");
  }
  return new Promise((resolve, reject) => {
    const call = request(target.url, {
      headers: { "user-agent": vendorUserAgent },
      lookup: target.lookup,
      agent: false,
      signal: AbortSignal.timeout(timeoutMs),
    }, (response) => {
      if (response.statusCode !== 200) {
        response.destroy();
        reject(new ProviderError("Provider download failed", "temporary", String(response.statusCode)));
        return;
      }
      const stream = Readable.toWeb(response) as unknown as ReadableStream<Uint8Array>;
      resolve(stream);
    });
    call.once("error", () => reject(new ProviderError("Provider download failed", "temporary")));
    call.end();
  });
}
