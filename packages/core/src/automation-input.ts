import { RE2JS } from "re2js";
import { z } from "zod";
import { mailAddressSchema, mailIdSchema } from "./mail-input";

// PostgreSQL JSONB rejects NUL and unpaired UTF-16 surrogates. The Unicode
// flag keeps valid surrogate pairs (including emoji) intact.
const isStorable = (value: string) => !/[\0\uD800-\uDFFF]/u.test(value);
const storedText = z.string().refine(isStorable);

export const automationFields = {
  email: "message", from: "address", to: "addressList", cc: "addressList", anyRecipient: "addressList", deliveredTo: "address",
  plusTag: "text", replyTo: "addressList", subject: "text", body: "text", header: "text",
  hasAttachments: "boolean", attachmentName: "textList", attachmentType: "textList",
  attachmentCount: "number", size: "number",
} as const;
const common = ["equals", "notEquals", "contains", "notContains", "matchesRegex", "isEmpty", "isNotEmpty"] as const;
const text = [...common, "startsWith", "endsWith", "notMatchesRegex"] as const;
const domain = ["domainIs", "domainIsNot"] as const;
export const automationOperators = {
  message: ["ai"], text: [...text, "ai"], address: [...common, ...domain, "ai"],
  addressList: [...text, ...domain, "ai"], textList: [...text, ...domain, "ai"],
  number: ["eq", "neq", "gt", "gte", "lt", "lte"], boolean: ["isTrue", "isFalse"],
} as const;
type Field = keyof typeof automationFields;
export const aiEligibleFields = ["email", "from", "to", "cc", "replyTo", "deliveredTo", "subject", "body", "header", "attachmentName"] as const;
export function isAIEligible(field: Field) {
  return (aiEligibleFields as readonly Field[]).includes(field);
}
type Operator = typeof automationOperators[keyof typeof automationOperators][number];

export const automationConditionSchema = z.strictObject({
  type: z.literal("condition"),
  field: z.enum(Object.keys(automationFields) as Field[]),
  operator: z.enum([...new Set<Operator>(Object.values(automationOperators).flat())]),
  value: z.union([storedText, z.number(), z.boolean()]).optional(),
  header: z.string().regex(/^[!-9;-~]{1,998}$/).optional(),
}).superRefine((condition, ctx) => {
  const { field, operator, value, header } = condition;
  const kind = automationFields[field];
  const issue = (key: string) => ctx.addIssue({ code: "custom", path: [key], message: "Invalid " + key });
  if (!(automationOperators[kind] as readonly string[]).includes(operator)) issue("operator");
  if ((field === "header") !== !!header) issue("header");
  if (operator === "ai") {
    if (!isAIEligible(field)) issue("operator");
    if (typeof value !== "string" || !value.trim() || value.trim().length > 2000) issue("value");
    else condition.value = value.trim();
    return;
  }
  if (typeof value === "string" && value.length > 1000) issue("value");
  if (kind === "boolean" || operator === "isEmpty" || operator === "isNotEmpty") {
    if (value !== undefined) issue("value");
  } else if (kind === "number") {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) issue("value");
  } else if (typeof value !== "string") issue("value");
  else if (operator === "matchesRegex" || operator === "notMatchesRegex") {
    if (value.length > 500) return issue("value");
    try { RE2JS.compile(value, RE2JS.CASE_INSENSITIVE); } catch { ctx.addIssue({ code: "custom", path: ["value"], message: "Invalid regular expression" }); }
  }
});
export type Condition = z.infer<typeof automationConditionSchema>;
export type Group = { type: "group"; combinator: "and" | "or"; children: (Group | Condition)[] };

// Bound recursion during parsing, including when generating OpenAPI and MCP JSON schemas.
function group(depth: number): z.ZodType<Group, Group> {
  const node = depth === 3 ? automationConditionSchema : z.union([automationConditionSchema, group(depth + 1)]);
  return z.strictObject({ type: z.literal("group"), combinator: z.enum(["and", "or"]), children: z.array(node).min(1).max(20) });
}
function countNodes(node: Group | Condition): number {
  return node.type === "condition" ? 1 : 1 + node.children.reduce((n, child) => n + countNodes(child), 0);
}
function aiLeaves(node: Group | Condition): Condition[] {
  return node.type === "group" ? node.children.flatMap(aiLeaves) : node.operator === "ai" ? [node] : [];
}
export function decisionConditions(trigger: Trigger) {
  return trigger.match === "all" ? [] : aiLeaves(trigger.root);
}
export const automationTriggerSchema = z.discriminatedUnion("match", [
  z.strictObject({ match: z.literal("all") }),
  z.strictObject({ match: z.literal("conditions"), root: group(1).refine(root => countNodes(root) <= 50 && aiLeaves(root).length <= 5) }),
]);
export type Trigger = z.output<typeof automationTriggerSchema>;
const id = mailIdSchema.refine(isStorable);
const labelNames = z.array(storedText.trim().min(1).max(100)).min(1).max(10);
export const automationActionSchema = z.discriminatedUnion("type", [
  z.strictObject({ id, type: z.enum(["star", "moveToTrash", "markSpam", "drop"]) }),
  // Legacy filters can explicitly clear read/archive state.
  z.strictObject({ id, type: z.enum(["markRead", "archive"]), value: z.literal(false).optional() }),
  z.strictObject({ id, type: z.enum(["addLabels", "removeLabels"]), labelNames }),
  z.strictObject({ id, type: z.literal("forward"), to: z.array(mailAddressSchema.shape.address.refine(isStorable)).min(1).max(10) }),
  z.strictObject({ id, type: z.literal("autoReply"), subject: storedText.max(998).regex(/^[^\x00-\x1f\x7f-\x9f]*$/).optional(),
    text: storedText.min(1).max(65_536) }),
]);
export type AutomationAction = z.infer<typeof automationActionSchema>;
export const automationActionsSchema = z.array(automationActionSchema).min(1).max(20).refine(actions => {
  const local = actions.filter(a => a.type !== "forward" && a.type !== "autoReply");
  return new Set(actions.map(a => a.id)).size === actions.length &&
    new Set(local.map(a => a.type)).size === local.length && (actions.length === 1 || !actions.some(a => a.type === "drop"));
});
const ids = z.array(id).min(1).refine(values => new Set(values).size === values.length);
export const automationSchema = z.strictObject({
  name: storedText.trim().min(1).max(100), enabled: z.boolean().optional(), inboxIds: ids.nullable(),
  trigger: automationTriggerSchema, actions: automationActionsSchema, stopProcessing: z.boolean().optional(),
});
export const updateAutomationSchema = automationSchema.partial().refine(data => Object.keys(data).length > 0);
export const reorderAutomationsSchema = z.strictObject({ ids });
export const previewAutomationSchema = z.strictObject({
  automation: automationSchema, inboxId: id.optional(), limit: z.number().int().min(1).max(200).optional(),
});
export type AutomationDraft = z.output<typeof automationSchema>;
