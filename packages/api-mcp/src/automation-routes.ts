import { automationSchema, mailIdSchema as id, previewAutomationSchema, reorderAutomationsSchema, updateAutomationSchema } from "@openagentinbox/core";
import { pageSchema, paginationSchema } from "@openagentinbox/shared";
import { z } from "zod";
import { defineRoute } from "./route";

const base = "/organizations/{organizationId}/automations";
const item = `${base}/{id}` as const;
const tag = "Automations";
const mutation = { idempotency: "memo", guard: { kind: "automation", scope: "automations:manage" } } as const;
const date = z.iso.datetime();
const automation = automationSchema.extend({
  id, organizationId: id, position: z.number().int(), revision: z.number().int(), enabled: z.boolean(),
  stopProcessing: z.boolean(), createdBy: id.nullable(), createdAt: date, updatedAt: date,
});
const run = z.object({
  id, organizationId: id, automationId: id, revision: z.number().int(), messageId: id.nullable(), inboxId: id,
  status: z.enum(["applied", "partial", "failed", "dropped"]), createdAt: date,
  actionResults: z.array(z.union([z.object({ type: z.literal("decision"), error: z.literal("decision_unavailable") }),
    z.object({ actionId: id, type: z.string(), status: z.enum(["done", "queued", "skipped", "failed"]), error: z.string().optional() })])),
});
const preview = z.object({
  messageId: id, inboxId: id, fromAddress: z.string(), fromName: z.string().nullable(), subject: z.string(), createdAt: date,
  matched: z.boolean(), conditions: z.array(z.object({ path: z.array(z.number().int()), matched: z.boolean(),
    probability: z.number().min(0).max(1).optional(), unavailable: z.boolean().optional(), notChecked: z.boolean().optional() })),
});

export const automationRoutes = [
  defineRoute({
    method: "get", path: base, tag, operationId: "listAutomations", summary: "List visible incoming mail automations in execution order",
    query: z.strictObject({ inboxId: id.optional() }),
    response: z.array(automation.extend({ matchedCount: z.number().int(), lastMatchedAt: date.nullable() })),
    handle: ({ services, actor, params, query }) => services.automations.list(actor, params.organizationId, query.inboxId),
  }),
  defineRoute({
    ...mutation, method: "post", path: base, tag, operationId: "createAutomation", requiresDecisionModel: true, summary: "Create an incoming mail automation. Use the ai operator on the email field or supported text fields with a question as value.",
    status: 201, body: automationSchema, response: automation,
    handle: ({ services, actor, params, body }) => services.automations.create(actor, params.organizationId, body),
  }),
  defineRoute({
    ...mutation, method: "post", path: `${base}/reorder`, tag, operationId: "reorderAutomations", summary: "Reorder selected automations within their positions",
    status: 204, body: reorderAutomationsSchema,
    handle: ({ services, actor, params, body }) => services.automations.reorder(actor, params.organizationId, body),
  }),
  defineRoute({
    method: "post", path: `${base}/preview`, tag, operationId: "previewAutomation", summary: "Test a draft against recent inbound messages without applying actions",
    body: previewAutomationSchema, response: z.array(preview),
    handle: ({ services, actor, params, body }) => services.automations.preview(actor, params.organizationId, body),
  }),
  defineRoute({
    method: "get", path: item, tag, operationId: "getAutomation", summary: "Get an automation", response: automation,
    handle: ({ services, actor, params }) => services.automations.get(actor, params.organizationId, params.id),
  }),
  defineRoute({
    ...mutation, method: "patch", path: item, tag, operationId: "updateAutomation", requiresDecisionModel: true, summary: "Update an automation",
    body: updateAutomationSchema, response: automation,
    handle: ({ services, actor, params, body }) => services.automations.update(actor, params.organizationId, params.id, body),
  }),
  defineRoute({
    ...mutation, method: "delete", path: item, tag, operationId: "deleteAutomation", summary: "Delete an automation and its history", status: 204,
    handle: ({ services, actor, params }) => services.automations.remove(actor, params.organizationId, params.id),
  }),
  defineRoute({
    method: "get", path: `${item}/runs`, tag, operationId: "listAutomationRuns", summary: "List recent automation runs",
    query: paginationSchema, response: pageSchema(run),
    handle: ({ services, actor, params, query }) => services.automations.runs(actor, params.organizationId, params.id, query),
  }),
];
