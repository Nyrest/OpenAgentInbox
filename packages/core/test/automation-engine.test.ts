import { expect, test } from "bun:test";
import { buildMessageFacts, evaluate, explain } from "../src/automation-engine";
import {
  automationConditionSchema, automationFields, automationOperators, automationSchema, automationTriggerSchema,
  type Condition, type Group, type Trigger,
} from "../src/automation-input";

const facts = buildMessageFacts({
  from: [{ address: "Ada@Example.com", name: "Ada Lovelace" }],
  to: [{ address: "other@example.net" }, { address: "Ada@example.com" }], cc: [], replyTo: [],
  subject: "Ada@example.com", text: null, html: "<p>Hello &amp; World</p>",
  headers: [{ name: "X-Test", value: "One" }, { name: "x-test", value: "Two" }],
  attachments: [{ filename: "inline", mimeType: "image/png", contentDisposition: "inline" },
    { filename: "Ada@example.com", mimeType: "text/plain" }], size: 42,
}, { recipient: "alias+Foo@example.net" }, { email: "inbox@example.net" });
const condition = (field: Condition["field"], operator: Condition["operator"], value?: Condition["value"]): Condition =>
  ({ type: "condition", field, operator, value });
function trigger(...children: Group["children"]): Trigger {
  return { match: "conditions", root: { type: "group", combinator: "and", children } };
}

test("every allowed operator by field kind uses case-insensitive any/none semantics", () => {
  const values: Partial<Record<Condition["operator"], string | number>> = {
    equals: "ADA@example.com", notEquals: "Ada@example.com", contains: "DA@", notContains: "da@",
    startsWith: "AD", endsWith: ".COM", domainIs: "EXAMPLE.COM", domainIsNot: "example.com",
    matchesRegex: "^aDA@", notMatchesRegex: "^ADA@", eq: 42, neq: 42, gt: 41, gte: 42, lt: 43, lte: 42,
  };
  for (const field of ["subject", "from", "to", "attachmentName", "size", "hasAttachments"] as const) {
    for (const op of automationOperators[automationFields[field]]) {
      const leaf = automationConditionSchema.parse(condition(field, op, values[op]));
      expect(evaluate(trigger(leaf), facts)).toBe(!["notEquals", "notContains", "domainIsNot", "notMatchesRegex", "neq", "isEmpty", "isFalse"].includes(op));
    }
  }
  expect(evaluate(trigger(condition("to", "notEquals", "absent"), condition("from", "contains", "lovelace"),
    condition("cc", "notContains", "foo"), condition("replyTo", "isEmpty"), condition("attachmentCount", "eq", 1),
    condition("body", "contains", "hello & world"), condition("plusTag", "equals", "foo"),
    condition("anyRecipient", "contains", "+foo"), condition("attachmentType", "equals", "text/plain"),
    { ...condition("header", "equals", "one"), header: "x-test" },
    { ...condition("header", "isEmpty"), header: "missing" }), facts)).toBe(true);
});

test("nested groups explain all leaves including short-circuited conditions and respect empty identities", () => {
  const or: Group = { type: "group", combinator: "or", children: [] };
  expect(evaluate(trigger(), facts)).toBe(true);
  expect(evaluate(trigger(or), facts)).toBe(false);
  or.children.push(condition("size", "eq", 42), condition("cc", "isNotEmpty"));
  expect(explain(trigger(or), facts)).toEqual({ matched: true, conditions: [
    { path: [0, 0], matched: true }, { path: [0, 1], matched: false },
  ] });
  const group: Group = { type: "group", combinator: "and", children: [or] };
  expect(automationTriggerSchema.safeParse(trigger(group)).success).toBe(true);
  expect(automationTriggerSchema.safeParse(trigger({ ...group, children: [group] })).success).toBe(false);
  expect(automationTriggerSchema.safeParse(trigger(...Array(20).fill(or))).success).toBe(false);
  expect(automationTriggerSchema.safeParse(trigger()).success).toBe(false);
});

test("rejects invalid operators, headers, action conflicts and unsafe patterns at the field", () => {
  for (const leaf of [condition("size", "contains", "a"), condition("subject", "equals", 42),
    { ...condition("header", "isEmpty"), header: "x:bad" }, condition("body", "matchesRegex", "a".repeat(501))]) {
    expect(automationConditionSchema.safeParse(leaf).success).toBe(false);
  }
  const invalid = automationTriggerSchema.safeParse(trigger(condition("body", "matchesRegex", "(")));
  expect(invalid.error?.issues[0]?.path.at(-1)).toBe("value");
  expect(evaluate(trigger(condition("body", "matchesRegex", "^(a+)+$")), { ...facts, body: "a".repeat(262143) + "!" })).toBe(false);
  for (const type of ["drop", "star"]) {
    expect(automationSchema.safeParse({ name: "x", trigger: { match: "all" }, inboxIds: null,
      actions: [{ id: "a", type }, { id: "b", type: "star" }] }).success).toBe(false);
  }
});
