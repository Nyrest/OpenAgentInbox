import {
  createDraftSchema, draftAttachmentSchema, forwardMessageSchema, inboxLabelInputSchema, messageListSchema,
  messageStateSchema, replyMessageSchema, sendDraftSchema, sendMessageSchema, threadListSchema, updateDraftSchema,
} from "@openagentinbox/core";
import { pageSchema, paginationSchema, ValidationError } from "@openagentinbox/shared";
import { z } from "zod";
import { defineRoute, inboxWrite } from "./route";
import * as schemas from "./schemas";

export const booleanQuery = z.enum(["true", "false"]).transform((value) => value === "true");
const messagesQuery = messageListSchema.extend({
  archived: booleanQuery.optional(), starred: booleanQuery.optional(), unread: booleanQuery.optional(),
});
const messageState = messageStateSchema.omit({ inboxId: true, messageId: true });
const sendBody = sendMessageSchema.omit({ inboxId: true, idempotencyKey: true });
const replyBody = replyMessageSchema.omit({ inboxId: true, messageId: true, idempotencyKey: true, replyAll: true });
const forwardBody = forwardMessageSchema.omit({ inboxId: true, messageId: true, idempotencyKey: true });
const draftBody = createDraftSchema.omit({ inboxId: true });
const draftEdit = updateDraftSchema.omit({ inboxId: true, draftId: true });
const draftSend = sendDraftSchema.omit({ inboxId: true, draftId: true, idempotencyKey: true });
const scheduleTime = { scheduledAt: z.iso.datetime({ offset: true }) };
const uploadQuery = draftAttachmentSchema.omit({ inboxId: true, draftId: true, contentType: true });
const uploadResult = z.object({ attachment: schemas.attachment, revision: z.number().int() });
const draftGuard = inboxWrite("drafts:manage", "send");
const sendGuard = inboxWrite("messages:send", "send");
const labelGuard = inboxWrite("labels:manage");
const labelChangeGuard = inboxWrite("labels:manage", "send");
const empty = { status: 204 as const };
const queued = { status: 202 as const, response: schemas.sendReceipt, idempotency: "core" as const };

function contentDisposition(name: string | null) {
  const filename = name || "attachment";
  const fallback = filename.replace(/[^a-zA-Z\d._-]/g, "_") || "attachment";
  const utf8 = encodeURIComponent(Buffer.from(filename, "utf8").toString("utf8"))
    .replace(/['()*]/g, (value) => `%${value.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${fallback}"; filename*=UTF-8''${utf8}`;
}

function replyRoute<const Path extends "/inboxes/{inboxId}/messages/{messageId}/reply" | "/inboxes/{inboxId}/messages/{messageId}/reply-all">(
  path: Path, all: boolean,
) {
  return defineRoute({
    ...queued, method: "post", path, summary: all ? "Reply to all recipients" : "Reply to a message",
    operationId: all ? "replyAll" : "reply", tag: "Messages", body: replyBody,
    handle: ({ services, actor, params, body, idempotencyKey }) =>
      services.messages.reply(actor, { ...body, ...params, idempotencyKey: idempotencyKey!, replyAll: all }),
  });
}

export const mailRoutes = [
  defineRoute({
    method: "get", path: "/messages", operationId: "listMessages", summary: "List authorized messages",
    tag: "Messages", query: messagesQuery, response: pageSchema(schemas.summary),
    handle: ({ services, actor, query }) => services.messages.listMessages(actor, query),
  }),
  defineRoute({
    method: "get", path: "/inboxes/{inboxId}/messages", operationId: "listInboxMessages", summary: "List messages in an inbox",
    tag: "Messages", query: messagesQuery.omit({ inboxId: true }), response: pageSchema(schemas.summary),
    handle: ({ services, actor, params, query }) => services.messages.listMessages(actor, { ...query, ...params }),
  }),
  defineRoute({
    method: "get", path: "/threads", operationId: "listThreads", summary: "List authorized threads",
    tag: "Threads", query: threadListSchema, response: pageSchema(schemas.thread),
    handle: ({ services, actor, query }) => services.messages.listThreads(actor, query),
  }),
  defineRoute({
    method: "get", path: "/inboxes/{inboxId}/threads", operationId: "listInboxThreads", summary: "List threads in an inbox",
    tag: "Threads", query: threadListSchema.omit({ inboxId: true }), response: pageSchema(schemas.thread),
    handle: ({ services, actor, params, query }) => services.messages.listThreads(actor, { ...query, ...params }),
  }),
  defineRoute({
    method: "get", path: "/inboxes/{inboxId}/threads/{threadId}", operationId: "getThread", summary: "Read a thread",
    tag: "Threads", response: z.object({ thread: schemas.thread, messages: z.array(schemas.summary), nextCursor: z.string().nullable() }),
    handle: ({ services, actor, params }) => services.messages.getThread(actor, params),
  }),
  defineRoute({
    method: "get", path: "/inboxes/{inboxId}/messages/{messageId}", operationId: "getMessage", summary: "Read a message",
    tag: "Messages", response: schemas.detail,
    handle: ({ services, actor, params }) => services.messages.getMessage(actor, params),
  }),
  defineRoute({
    ...queued, method: "post", path: "/inboxes/{inboxId}/messages", operationId: "sendMessage", summary: "Queue a message for delivery",
    tag: "Messages", body: sendBody,
    handle: ({ services, actor, params, body, idempotencyKey }) =>
      services.messages.send(actor, { ...body, ...params, idempotencyKey: idempotencyKey! }),
  }),
  replyRoute("/inboxes/{inboxId}/messages/{messageId}/reply", false),
  replyRoute("/inboxes/{inboxId}/messages/{messageId}/reply-all", true),
  defineRoute({
    ...queued, method: "post", path: "/inboxes/{inboxId}/messages/{messageId}/forward", operationId: "forwardMessage",
    summary: "Forward a message", tag: "Messages", body: forwardBody,
    handle: ({ services, actor, params, body, idempotencyKey }) =>
      services.messages.forward(actor, { ...body, ...params, idempotencyKey: idempotencyKey! }),
  }),
  defineRoute({
    method: "patch", path: "/inboxes/{inboxId}/messages/{messageId}/state", operationId: "setMessageState",
    summary: "Update message read, archive, trash, spam or star state", tag: "Messages", body: messageState, response: schemas.summary,
    idempotency: "memo", guard: sendGuard,
    handle: ({ services, actor, params, body }) => services.messages.setMessageState(actor, { ...body, ...params }),
  }),
  defineRoute({
    ...empty, method: "put", path: "/inboxes/{inboxId}/messages/{messageId}/labels/{labelId}", operationId: "assignMessageLabel",
    summary: "Assign a label to a message", tag: "Labels", idempotency: "memo", guard: labelChangeGuard,
    handle: ({ services, actor, params }) => services.messages.setMessageLabel(actor, { ...params, assigned: true }),
  }),
  defineRoute({
    ...empty, method: "delete", path: "/inboxes/{inboxId}/messages/{messageId}/labels/{labelId}", operationId: "removeMessageLabel",
    summary: "Remove a label from a message", tag: "Labels", idempotency: "memo", guard: labelChangeGuard,
    handle: ({ services, actor, params }) => services.messages.setMessageLabel(actor, { ...params, assigned: false }),
  }),
  defineRoute({
    method: "get", path: "/inboxes/{inboxId}/labels", operationId: "listLabels", summary: "List inbox labels",
    tag: "Labels", response: z.array(schemas.labels),
    handle: ({ services, actor, params }) => services.labels.list(actor, params.inboxId),
  }),
  defineRoute({
    method: "post", path: "/inboxes/{inboxId}/labels", operationId: "createLabel", summary: "Create an inbox label",
    tag: "Labels", status: 201, body: inboxLabelInputSchema.omit({ inboxId: true }), response: schemas.labels,
    idempotency: "memo", guard: labelGuard,
    handle: ({ services, actor, params, body }) => services.labels.create(actor, { ...body, ...params }),
  }),
  defineRoute({
    ...empty, method: "delete", path: "/inboxes/{inboxId}/labels/{labelId}", operationId: "deleteLabel",
    summary: "Delete an inbox label", tag: "Labels", idempotency: "memo", guard: labelGuard,
    handle: ({ services, actor, params }) => services.labels.remove(actor, params.inboxId, params.labelId),
  }),
  defineRoute({
    method: "get", path: "/inboxes/{inboxId}/drafts", operationId: "listDrafts", summary: "List drafts",
    tag: "Drafts", query: paginationSchema, response: pageSchema(schemas.draft),
    handle: ({ services, actor, params, query }) => services.drafts.list(actor, { ...query, ...params }),
  }),
  defineRoute({
    method: "get", path: "/inboxes/{inboxId}/drafts/{draftId}", operationId: "getDraft", summary: "Read a draft",
    tag: "Drafts", response: schemas.draft.extend({ attachments: z.array(schemas.attachment) }),
    handle: ({ services, actor, params }) => services.drafts.get(actor, params),
  }),
  defineRoute({
    method: "post", path: "/inboxes/{inboxId}/drafts", operationId: "createDraft", summary: "Create a draft",
    tag: "Drafts", status: 201, response: schemas.draft, body: draftBody, idempotency: "memo", guard: draftGuard,
    handle: ({ services, actor, params, body }) => services.drafts.create(actor, { ...body, ...params }),
  }),
  defineRoute({
    method: "patch", path: "/inboxes/{inboxId}/drafts/{draftId}", operationId: "updateDraft", summary: "Update a draft revision",
    tag: "Drafts", response: schemas.draft, body: draftEdit, idempotency: "memo", guard: draftGuard,
    handle: ({ services, actor, params, body }) => services.drafts.update(actor, { ...body, ...params }),
  }),
  defineRoute({
    ...empty, method: "delete", path: "/inboxes/{inboxId}/drafts/{draftId}", operationId: "deleteDraft",
    summary: "Delete a draft", tag: "Drafts", idempotency: "memo", guard: draftGuard,
    handle: ({ services, actor, params }) => services.drafts.remove(actor, params),
  }),
  defineRoute({
    ...queued, method: "post", path: "/inboxes/{inboxId}/drafts/{draftId}/send", operationId: "sendDraft",
    summary: "Queue a draft for delivery", tag: "Drafts", body: draftSend,
    handle: ({ services, actor, params, body, idempotencyKey }) =>
      services.drafts.send(actor, { ...body, ...params, idempotencyKey: idempotencyKey! }),
  }),
  defineRoute({
    ...queued, method: "post", path: "/inboxes/{inboxId}/drafts/{draftId}/schedule", operationId: "scheduleDraft",
    summary: "Schedule draft delivery", tag: "Schedules", body: draftSend.extend(scheduleTime),
    handle: ({ services, actor, params, body, idempotencyKey }) =>
      services.drafts.schedule(actor, { ...body, ...params, idempotencyKey: idempotencyKey! }),
  }),
  defineRoute({
    method: "get", path: "/inboxes/{inboxId}/schedules", operationId: "listSchedules", summary: "List scheduled messages",
    tag: "Schedules", query: paginationSchema, response: pageSchema(schemas.schedule),
    handle: ({ services, actor, params, query }) => services.drafts.listScheduled(actor, { ...query, ...params }),
  }),
  defineRoute({
    method: "patch", path: "/inboxes/{inboxId}/schedules/{scheduleId}", operationId: "rescheduleDraft",
    summary: "Change scheduled delivery time", tag: "Schedules", response: schemas.schedule, body: z.strictObject(scheduleTime),
    idempotency: "memo", guard: draftGuard,
    handle: ({ services, actor, params, body }) => services.drafts.reschedule(actor, { ...body, ...params }),
  }),
  defineRoute({
    method: "delete", path: "/inboxes/{inboxId}/schedules/{scheduleId}", operationId: "cancelSchedule",
    summary: "Cancel scheduled delivery", tag: "Schedules", response: schemas.schedule, idempotency: "memo", guard: draftGuard,
    handle: ({ services, actor, params }) => services.drafts.cancel(actor, params),
  }),
  defineRoute({
    method: "post", path: "/inboxes/{inboxId}/drafts/{draftId}/attachments", operationId: "uploadDraftAttachment",
    summary: "Upload an attachment as raw bytes", tag: "Attachments", binary: "upload", query: uploadQuery,
    status: 201, response: uploadResult, idempotency: "memo", guard: draftGuard,
    async handle({ services, actor, params, query, request, stream }) {
      const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
      if (!contentType || !stream) throw new ValidationError("Attachment content type and body are required");
      return services.attachments.uploadDraft(actor, { ...query, ...params, contentType }, stream);
    },
  }),
  defineRoute({
    method: "get", path: "/inboxes/{inboxId}/messages/{messageId}/attachments", operationId: "listMessageAttachments",
    summary: "List attachment metadata", tag: "Attachments", response: z.array(schemas.attachment),
    handle: ({ services, actor, params }) => services.attachments.list(actor, params),
  }),
  defineRoute({
    method: "get", path: "/inboxes/{inboxId}/attachments/{attachmentId}", operationId: "downloadAttachment",
    summary: "Stream an attachment", tag: "Attachments", binary: "download",
    async handle({ services, actor, params }) {
      const result = await services.attachments.download(actor, params);
      return new Response(result.body, { headers: {
        "content-type": "application/octet-stream",
        "content-length": String(result.attachment.sizeBytes),
        "content-disposition": contentDisposition(result.attachment.filename),
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy": "sandbox; default-src 'none'",
      } });
    },
  }),
  defineRoute({
    method: "delete", path: "/inboxes/{inboxId}/attachments/{attachmentId}", operationId: "removeDraftAttachment",
    summary: "Remove an attachment from a draft", tag: "Attachments", response: z.object({ revision: z.number().int() }),
    idempotency: "memo", guard: draftGuard,
    handle: ({ services, actor, params }) => services.attachments.removeDraft(actor, params),
  }),
];
