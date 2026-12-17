import type { messages, messageRecipients } from "@openagentinbox/db";
import { emailHtmlText, type ParsedMessage } from "@openagentinbox/mail-engine";
import { RE2JS } from "re2js";
import { subaddressOf } from "./inbound-routing";
import type { Condition, Group, Trigger } from "./automation-input";

type Address = { address: string; name?: string | null };
type Input = Pick<ParsedMessage, "subject" | "text" | "html" | "headers"> & {
  from: Address[]; to: Address[]; cc: Address[]; replyTo: Address[];
  attachments: { filename?: string | null; mimeType: string; contentDisposition?: string | null }[];
  size: number | null;
};
export function buildMessageFacts(parsed: Input, route: { recipient: string } | undefined, inbox: { email: string }) {
  const delivered: Address = { address: route?.recipient ?? inbox.email };
  const parts = parsed.attachments.filter(part => part.contentDisposition !== "inline");
  const body = parsed.text ?? (parsed.html ? emailHtmlText(parsed.html.slice(0, 262144)) : "");
  return {
    from: parsed.from.slice(0, 1), to: parsed.to, cc: parsed.cc, replyTo: parsed.replyTo,
    deliveredTo: [delivered], anyRecipient: [...parsed.to, ...parsed.cc, delivered],
    plusTag: subaddressOf(delivered.address) ?? "", subject: parsed.subject, headers: parsed.headers,
    body: new TextDecoder().decode(new TextEncoder().encode(body.slice(0, 262144)).subarray(0, 262144)),
    hasAttachments: !!parts.length, attachmentCount: parts.length, size: parsed.size,
    attachmentName: parts.flatMap(p => p.filename ? [p.filename] : []), attachmentType: parts.map(p => p.mimeType),
  };
}
export type MessageFacts = ReturnType<typeof buildMessageFacts>;

type StoredMessage = Pick<typeof messages.$inferSelect, "fromAddress" | "fromName" | "subject" | "textBody" |
  "htmlBody" | "headersJson" | "replyTo" | "rawSize" | "envelopeRecipient">;

export function storedMessageFacts(message: StoredMessage, email: string,
  recipients: (typeof messageRecipients.$inferSelect)[], parts: Input["attachments"]) {
  const addresses = (kind: "to" | "cc") => recipients.filter(r => r.kind === kind)
    .map(r => ({ address: r.email, name: r.name }));
  return buildMessageFacts({
    from: message.fromAddress ? [{ address: message.fromAddress, name: message.fromName }] : [],
    to: addresses("to"), cc: addresses("cc"), subject: message.subject, text: message.textBody, html: message.htmlBody,
    headers: message.headersJson, replyTo: message.replyTo, attachments: parts, size: message.rawSize,
  }, message.envelopeRecipient ? { recipient: message.envelopeRecipient } : undefined, { email });
}

function test(condition: Condition, facts: MessageFacts) {
  const { field, operator, header, value } = condition;
  const actual = field === "header"
    ? facts.headers.find(h => h.name.toLowerCase() === header?.toLowerCase())?.value ?? ""
    : facts[field];
  if (actual === null) return false;
  if (typeof actual === "boolean") return operator === "isTrue" ? actual : !actual;
  if (typeof actual === "number" && typeof value === "number") {
    switch (operator) {
      case "eq": return actual === value;
      case "neq": return actual !== value;
      case "gt": return actual > value;
      case "gte": return actual >= value;
      case "lt": return actual < value;
      case "lte": return actual <= value;
    }
  }
  if (typeof actual === "number") return false;
  if (operator === "isEmpty") return !actual.length;
  if (operator === "isNotEmpty") return !!actual.length;
  const items = typeof actual === "string" ? [actual] : actual;
  const pattern = String(value);
  const needle = pattern.toLowerCase();
  const regex = operator === "matchesRegex" || operator === "notMatchesRegex"
    ? RE2JS.compile(pattern, RE2JS.CASE_INSENSITIVE) : undefined;
  const found = items.some(item => {
    if (operator === "domainIs" || operator === "domainIsNot") {
      const address = typeof item === "string" ? item : item.address;
      return address.includes("@") && address.slice(address.lastIndexOf("@") + 1).toLowerCase() === needle;
    }
    const values = typeof item === "string" ? [item] : [item.address, item.name];
    return values.some(raw => {
      if (raw == null) return false;
      const text = raw.toLowerCase();
      switch (operator) {
        case "equals": case "notEquals": return text === needle;
        case "contains": case "notContains": return text.includes(needle);
        case "startsWith": return text.startsWith(needle);
        case "endsWith": return text.endsWith(needle);
        default: return regex?.matcher(raw).find() ?? false;
      }
    });
  });
  return operator.startsWith("not") || operator === "domainIsNot" ? !found : found;
}

export function explain(trigger: Trigger, facts: MessageFacts) {
  const conditions: { path: number[]; matched: boolean }[] = [];
  function visit(node: Group | Condition, path: number[]): boolean {
    if (node.type === "condition") {
      const matched = test(node, facts);
      conditions.push({ path, matched });
      return matched;
    }
    const results = node.children.map((child, index) => visit(child, [...path, index]));
    return node.combinator === "and" ? results.every(Boolean) : results.some(Boolean);
  }
  return { matched: trigger.match === "all" || visit(trigger.root, []), conditions };
}

export function evaluate(trigger: Trigger, facts: MessageFacts) {
  return explain(trigger, facts).matched;
}
