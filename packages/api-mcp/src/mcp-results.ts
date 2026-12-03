import type { CallToolResult, ReadResourceResult } from "@modelcontextprotocol/sdk/types.js";
import { wrapUntrustedEmailContent } from "@openagentinbox/shared";

export function dataResult(payload: unknown, extra: CallToolResult["content"] = []): CallToolResult {
  const object = payload !== null && typeof payload === "object" && !Array.isArray(payload) ? payload : { items: payload };
  const encoded = JSON.stringify(object);
  const structuredContent = JSON.parse(encoded) as Record<string, unknown>;
  return { structuredContent, content: [{ type: "text", text: encoded }, ...extra] };
}

export function jsonResource(uri: URL, payload: unknown): ReadResourceResult {
  return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(payload) }] };
}

export function untrusted(value: string): string;
export function untrusted(value: string | null): string | null;
export function untrusted(value: string | null | undefined): string | null | undefined;
export function untrusted(value: string | null | undefined) {
  return typeof value === "string" ? wrapUntrustedEmailContent(value) : value;
}

export function emailSummary<T extends { subject: string; fromName: string | null }>(message: T) {
  return { ...message, subject: untrusted(message.subject), fromName: untrusted(message.fromName) };
}

export function attachmentSummary<T extends { filename: string | null; extractedText: string | null }>(attachment: T) {
  const maxExtractedText = 16_384;
  return {
    ...attachment,
    filename: attachment.filename === null ? null : wrapUntrustedEmailContent(attachment.filename, "attachment"),
    extractedText: attachment.extractedText === null ? null
      : wrapUntrustedEmailContent(attachment.extractedText.slice(0, maxExtractedText), "attachment"),
    extractedTextTruncated: (attachment.extractedText?.length ?? 0) > maxExtractedText,
  };
}

export function namedAddress<T extends { name?: string | null }>(recipient: T) {
  return { ...recipient, name: untrusted(recipient.name) };
}

export function threadSummary<T extends { subject: string; participants: string[] }>(thread: T) {
  return { ...thread, subject: untrusted(thread.subject), participants: thread.participants.map((participant) => untrusted(participant)) };
}
