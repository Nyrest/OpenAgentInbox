import { request } from "node:https";
import { Readable } from "node:stream";
import { nodeReadable } from "@openagentinbox/mail-engine";
import { ValidationError } from "@openagentinbox/shared";
import { assertSafeExternalUrl, resolveAndValidateHostname, type HostResolver } from "@openagentinbox/shared/ssrf";
import type { BinarySource, OutboundMessage, ProviderFields, WebhookResult } from "./contracts";

export type ProviderFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;
export type ProviderOptions = {
  fetch?: ProviderFetch;
  resolver?: HostResolver;
  download?: (url: string) => Promise<ReadableStream<Uint8Array>>;
  mailConnection?: { resolveAddress(hostname: string): Promise<string>; ca?: string };
};

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly outcome: "temporary" | "permanent" | "unknown",
    readonly responseCode?: string,
  ) {
    super(message);
    this.name = "ProviderError";
  }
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

export async function readBytes(source: BinarySource, limit = maxMessageBytes): Promise<Buffer> {
  const output: Buffer[] = [];
  let length = 0;
  for await (const chunk of nodeReadable(source)) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += bytes.length;
    if (length > limit) throw new ValidationError("Provider message exceeds the byte limit");
    output.push(bytes);
  }
  return Buffer.concat(output, length);
}

export async function readWebhookBody(request: Request, limit = webhookJsonLimit): Promise<Buffer> {
  if (!request.body || Number(request.headers.get("content-length")) > limit) {
    throw new ValidationError("Invalid provider webhook body");
  }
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
    const body = await readBytes(attachment.content, remaining);
    attachments.push({ ...attachment, content: body.toString("base64") });
    remaining -= body.length;
  }
  return attachments;
}

export async function requestJson(
  fetcher: ProviderFetch, url: string, request: RequestInit = {}, idempotent = false,
): Promise<Record<string, unknown>> {
  const method = request.method ?? "GET";
  let response: Response;
  try {
    response = await fetcher(url, { ...request, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new ProviderError("Provider connection did not return a response", method === "GET" || idempotent ? "temporary" : "unknown");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    const outcome = response.status === 429 ? "temporary" : response.status >= 500
      ? method === "GET" || idempotent ? "temporary" : "unknown"
      : "permanent";
    throw new ProviderError("Provider rejected the request", outcome, String(response.status));
  }

  try {
    if (!response.body) throw new Error();
    return parseJson((await readBytes(response.body, 4 * 1024 * 1024)).toString("utf8"));
  } catch {
    throw new ProviderError("Provider returned an invalid response", method === "GET" || idempotent ? "temporary" : "unknown");
  }
}

export async function mailTarget(fields: ProviderFields, options: ProviderOptions) {
  const hostname = required(fields, "host").replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const port = Number(required(fields, "port"));
  const tls = required(fields, "tls");
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !["implicit", "starttls"].includes(tls)) {
    throw new ValidationError("Mail provider requires a valid port and TLS mode");
  }
  const host = options.mailConnection
    ? await options.mailConnection.resolveAddress(hostname)
    : (await resolveAndValidateHostname(hostname, options.resolver))[0]?.address;
  if (!host) throw new ValidationError("Missing provider host address");
  return { host, hostname, port, secure: tls === "implicit", ca: options.mailConnection?.ca };
}

/** Download only over pinned HTTPS, with no redirects and no provider auth headers. */
export async function downloadPinned(url: string, resolver?: HostResolver): Promise<ReadableStream<Uint8Array>> {
  const target = await assertSafeExternalUrl(url, resolver);
  if (target.url.protocol !== "https:" || (target.url.port && target.url.port !== "443")) {
    throw new ValidationError("Provider download requires HTTPS");
  }
  return new Promise((resolve, reject) => {
    const call = request(target.url, {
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
