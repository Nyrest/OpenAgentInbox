import type { SchemaOutput } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import {
  automationSchema, updateAutomationSchema, reorderAutomationsSchema, previewAutomationSchema,
  attachmentLocatorSchema, createDraftSchema, createInboxSchema, createSubscriptionSchema,
  draftListSchema, draftLocatorSchema, eventListSchema, forwardMessageSchema, inboxAccessRuleSchema,
  mailIdSchema, messageLabelSchema, messageListSchema, messageLocatorSchema, metricsQuerySchema, replyMessageSchema,
  scheduleDraftSchema, scheduleLocatorSchema, searchQuerySchema, sendDraftSchema, sendMessageSchema,
  subscriptionLocatorSchema, threadListSchema, threadLocatorSchema, updateDraftSchema, updateInboxSchema,
} from "@openagentinbox/core";
import { paginationSchema } from "@openagentinbox/shared";
import { z } from "zod";
import { McpExtensionRegistry, type McpContext } from "./mcp-registry";
import { attachmentSummary, dataResult, emailSummary, namedAddress, threadSummary, untrusted } from "./mcp-results";
import { setDomainProviders } from "./schemas";

const id = mailIdSchema;
const inboxLocator = z.strictObject({ inboxId: id });
const organizationLocator = z.strictObject({ organizationId: id });
const inboxList = z.strictObject({ organizationId: id.optional(), ...paginationSchema.shape });
const metricsInput = organizationLocator.extend({ query: metricsQuerySchema.optional() });
const inlineBytes = 256 * 1024;
const attachmentInput = attachmentLocatorSchema.extend({
  includeContent: z.boolean().default(true),
  offset: z.number().int().nonnegative().default(0),
  length: z.number().int().positive().max(inlineBytes).default(inlineBytes),
});

type Operation<Schema extends z.ZodObject> = (input: SchemaOutput<Schema>, context: McpContext) => unknown;

function readOnlyTool<Schema extends z.ZodObject>(
  registry: McpExtensionRegistry, name: string, description: string, inputSchema: Schema, run: Operation<Schema>,
) {
  registry.registerTool(name, { description, inputSchema, annotations: { readOnlyHint: true, openWorldHint: false } },
    async (input, context) => dataResult(await run(input, context)));
}

function writeTool<Schema extends z.ZodObject>(
  registry: McpExtensionRegistry, name: string, description: string, inputSchema: Schema,
  run: Operation<Schema>, annotations: ToolAnnotations = {},
) {
  registry.registerTool(name, { description, inputSchema, annotations: { readOnlyHint: false, ...annotations } },
    async (input, context) => dataResult(await run(input, context)));
}

function draftSummary<T extends { subject: string; textBody: string | null; htmlBody: string | null }>(draft: T) {
  const { textBody: _text, htmlBody: _html, ...summary } = draft;
  return { ...summary, subject: untrusted(draft.subject) };
}

async function readAttachmentBytes(body: ReadableStream<Uint8Array>, length: number, signal: AbortSignal): Promise<Buffer> {
  const reader = body.getReader();
  const bytes = Buffer.alloc(length);
  let returned = 0;
  const abort = () => { void reader.cancel(signal.reason).catch(() => {}); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    while (returned < length) {
      signal.throwIfAborted();
      const result = await reader.read();
      if (result.done) break;
      if (result.value.byteLength > length - returned) throw new Error("Object storage returned too many bytes");
      bytes.set(result.value, returned);
      returned += result.value.byteLength;
    }
    signal.throwIfAborted();
    if (returned !== length) throw new Error("Object storage returned an incomplete byte range");
    return bytes;
  } finally {
    signal.removeEventListener("abort", abort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function registerCoreTools(registry: McpExtensionRegistry): void {
  const automation = organizationLocator.extend({ id });
  readOnlyTool(registry, "automations_list", "List visible automations in execution order.",
    organizationLocator.extend({ inboxId: id.optional() }),
    ({ organizationId, inboxId }, { services, actor }) => services.automations.list(actor, organizationId, inboxId));
  readOnlyTool(registry, "automations_get", "Get an automation.", automation,
    ({ organizationId, id }, { services, actor }) => services.automations.get(actor, organizationId, id));
  writeTool(registry, "automations_create", "Create an incoming mail automation. Use the ai operator on the email field or supported text fields with a question as value.",
    organizationLocator.extend({ automation: automationSchema }),
    ({ organizationId, automation }, { services, actor }) => services.automations.create(actor, organizationId, automation));
  writeTool(registry, "automations_update", "Change an automation.", automation.extend({ changes: updateAutomationSchema }),
    ({ organizationId, id, changes }, { services, actor }) => services.automations.update(actor, organizationId, id, changes));
  writeTool(registry, "automations_delete", "Delete an automation and its history.", automation,
    async ({ organizationId, id }, { services, actor }) => {
      await services.automations.remove(actor, organizationId, id);
      return { deleted: true };
    });
  writeTool(registry, "automations_reorder", "Reorder selected automations within their positions.",
    organizationLocator.extend(reorderAutomationsSchema.shape), async ({ organizationId, ids }, { services, actor }) => {
      await services.automations.reorder(actor, organizationId, { ids });
      return { ids };
    });
  readOnlyTool(registry, "automations_preview", "Test a draft without applying actions. The ai operator on email or supported fields sends up to 10 recent messages to the decision model with automations:manage.",
    organizationLocator.extend(previewAutomationSchema.shape), async ({ organizationId, ...input }, { services, actor }) =>
      (await services.automations.preview(actor, organizationId, input)).map(emailSummary));

  writeTool(registry, "domains_set_providers", "Link or unlink receiving and sending providers for a domain.",
    setDomainProviders.extend({ domainId: id }),
    async ({ domainId, ...links }, { services, actor }) =>
      (await services.domainSetup.link(actor, undefined, domainId, links)).domain);

  readOnlyTool(registry, "inboxes_list", "List inboxes accessible to this credential.", inboxList,
    (input, { services, actor }) => services.inboxes.listPage(actor, input));
  readOnlyTool(registry, "inboxes_get", "Read inbox settings.", inboxLocator,
    ({ inboxId }, { services, actor }) => services.inboxes.get(actor, inboxId));
  writeTool(registry, "inboxes_create", "Create an inbox in an authorized organization.",
    organizationLocator.extend({ inbox: createInboxSchema }),
    ({ organizationId, inbox }, { services, actor }) => services.inboxes.create(actor, organizationId, inbox));
  writeTool(registry, "inboxes_update", "Change an inbox's settings.", inboxLocator.extend({ changes: updateInboxSchema }),
    ({ inboxId, changes }, { services, actor }) => services.inboxes.update(actor, inboxId, changes));

  readOnlyTool(registry, "threads_list", "List authorized mail threads.", threadListSchema, async (input, { services, actor }) => {
    const page = await services.messages.listThreads(actor, input);
    return { ...page, items: page.items.map(threadSummary) };
  });
  readOnlyTool(registry, "threads_get", "Read a thread and its first page of message summaries.", threadLocatorSchema,
    async (input, { services, actor }) => {
      const result = await services.messages.getThread(actor, input);
      return { ...result, thread: threadSummary(result.thread), messages: result.messages.map(emailSummary) };
    });
  readOnlyTool(registry, "messages_list", "List authorized messages with pagination and mailbox filters.", messageListSchema,
    async (input, { services, actor }) => {
      const page = await services.messages.listMessages(actor, input);
      return { ...page, items: page.items.map(emailSummary) };
    });
  readOnlyTool(registry, "messages_get", "Read an authorized message. Extracted attachment text requires attachments:read.", messageLocatorSchema,
    async (input, { services, actor }) => {
      const message = await services.messages.getMessage(actor, input);
      return {
        ...emailSummary(message),
        headers: message.headers.map(({ name, value }) => ({ name, value: untrusted(value) })),
        replyTo: message.replyTo.map(namedAddress),
        textBody: untrusted(message.textBody),
        sanitizedHtml: untrusted(message.sanitizedHtml),
        recipients: message.recipients.map(namedAddress),
        attachments: message.attachments.map(attachmentSummary),
      };
    });
  readOnlyTool(registry, "threads_search",
    "Rank threads by best message with messages:read. Enable enhanced_search for hybrid ranking. Attachment text in snippets requires attachments:read.",
    searchQuerySchema, async (input, { services, actor }) => {
      const page = await services.search.searchThreads(actor, input);
      return {
        ...page,
        items: page.items.map((item) => ({ ...item, thread: threadSummary(item.thread), snippet: untrusted(item.snippet) })),
      };
    });
  readOnlyTool(registry, "messages_search",
    "Search messages with messages:read. Enable enhanced_search for hybrid ranking. Attachment text in snippets requires attachments:read.",
    searchQuerySchema, async (input, { services, actor }) => {
      const page = await services.search.search(actor, input);
      return {
        ...page,
        items: page.items.map((item) => ({ ...emailSummary(item), snippet: untrusted(item.snippet) })),
      };
    });
  writeTool(registry, "messages_send", "Queue an email for delivery using a caller-provided idempotency key.", sendMessageSchema,
    (input, { services, actor }) => services.messages.send(actor, input), { openWorldHint: true, idempotentHint: true });
  writeTool(registry, "messages_reply", "Queue a reply or reply-all to an authorized message.", replyMessageSchema,
    (input, { services, actor }) => services.messages.reply(actor, input), { openWorldHint: true, idempotentHint: true });
  writeTool(registry, "messages_forward", "Queue the forwarding of an authorized message.", forwardMessageSchema,
    (input, { services, actor }) => services.messages.forward(actor, input), { openWorldHint: true, idempotentHint: true });

  readOnlyTool(registry, "drafts_list", "List draft summaries and the revisions needed to edit them.", draftListSchema,
    async (input, { services, actor }) => {
      const page = await services.drafts.list(actor, input);
      return { ...page, items: page.items.map(draftSummary) };
    });
  writeTool(registry, "drafts_create", "Save a new draft.", createDraftSchema,
    async (input, { services, actor }) => draftSummary(await services.drafts.create(actor, input)));
  writeTool(registry, "drafts_update", "Update a draft using its current revision.", updateDraftSchema,
    async (input, { services, actor }) => draftSummary(await services.drafts.update(actor, input)));
  writeTool(registry, "drafts_delete", "Delete a draft.", draftLocatorSchema, async (input, { services, actor }) => {
    await services.drafts.remove(actor, input);
    return { deleted: true };
  }, { destructiveHint: true });
  writeTool(registry, "drafts_send", "Queue a saved draft for sending.", sendDraftSchema,
    (input, { services, actor }) => services.drafts.send(actor, input), { openWorldHint: true, idempotentHint: true });

  readOnlyTool(registry, "scheduled_list", "List scheduled messages in an inbox.", draftListSchema,
    (input, { services, actor }) => services.drafts.listScheduled(actor, input));
  writeTool(registry, "scheduled_create", "Schedule a saved draft for a future ISO timestamp.",
    scheduleDraftSchema.omit({ scheduledAt: true }).extend({ scheduledAt: z.iso.datetime({ offset: true }) }),
    (input, { services, actor }) => services.drafts.schedule(actor, input), { openWorldHint: true, idempotentHint: true });
  writeTool(registry, "scheduled_cancel", "Cancel a pending scheduled message.", scheduleLocatorSchema,
    (input, { services, actor }) => services.drafts.cancel(actor, input), { destructiveHint: true });

  readOnlyTool(registry, "attachments_list", "List attachments on an authorized message.", messageLocatorSchema,
    async (input, { services, actor }) => (await services.attachments.list(actor, input)).map(attachmentSummary));
  registry.registerTool("attachments_get", {
    description: "Read attachment metadata and an optional bounded byte range. Use nextOffset for larger files.",
    inputSchema: attachmentInput, annotations: { readOnlyHint: true, openWorldHint: false },
  }, async (input, { services, actor, origin }, signal) => {
    const result = await services.attachments.readRange(actor, input, signal);
    const uri = new URL(
      `/api/v1/inboxes/${encodeURIComponent(input.inboxId)}/attachments/${encodeURIComponent(input.attachmentId)}`, origin,
    ).href;
    if (!result.body) {
      return dataResult({ attachment: attachmentSummary(result.attachment), downloadUrl: uri, bytesReturned: 0, nextOffset: null });
    }
    const bytes = await readAttachmentBytes(result.body, result.length, signal);
    const end = input.offset + bytes.length;
    const chunkUri = input.offset === 0 && end === result.attachment.sizeBytes
      ? uri : `${uri}#bytes=${input.offset}-${end - 1}`;
    return dataResult({
      attachment: attachmentSummary(result.attachment), downloadUrl: uri,
      offset: input.offset, bytesReturned: bytes.length, nextOffset: bytes.length && end < result.attachment.sizeBytes ? end : null,
    }, bytes.length ? [{
      type: "resource", resource: { uri: chunkUri, mimeType: "application/octet-stream", blob: bytes.toString("base64") },
    }] : []);
  });

  readOnlyTool(registry, "labels_list", "List labels in an authorized inbox.", inboxLocator,
    ({ inboxId }, { services, actor }) => services.labels.list(actor, inboxId));
  writeTool(registry, "labels_apply", "Assign or remove a label on a message.", messageLabelSchema, async (input, { services, actor }) => {
    await services.messages.setMessageLabel(actor, input);
    return { assigned: input.assigned };
  }, { idempotentHint: true });
  readOnlyTool(registry, "access_rules_list", "List inbox allow and block rules.", inboxLocator,
    ({ inboxId }, { services, actor }) => services.inboxes.listAccessRules(actor, inboxId));
  writeTool(registry, "access_rules_create", "Create an inbox allow or block rule.", inboxLocator.extend({ rule: inboxAccessRuleSchema }),
    ({ inboxId, rule }, { services, actor }) => services.inboxes.addAccessRule(actor, inboxId, rule));
  writeTool(registry, "access_rules_delete", "Delete an inbox access rule.", inboxLocator.extend({ ruleId: id }),
    async ({ inboxId, ruleId }, { services, actor }) => {
      await services.inboxes.removeAccessRule(actor, inboxId, ruleId);
      return { deleted: true };
    }, { destructiveHint: true });

  readOnlyTool(registry, "events_list", "Read event history. Use the events/list RPC to discover event types.", eventListSchema,
    (input, { services, actor }) => services.events.listEvents(actor, input));
  writeTool(registry, "events_subscribe", "Create an organization webhook with a server-generated secret. MCP Events clients use the events/subscribe RPC.", createSubscriptionSchema,
    (input, { services, actor }) => services.events.createSubscription(actor, input), { openWorldHint: true });
  writeTool(registry, "events_unsubscribe", "Revoke an organization webhook by ID. MCP Events clients use the events/unsubscribe RPC.", subscriptionLocatorSchema,
    (input, { services, actor }) => services.events.revokeSubscription(actor, input), { destructiveHint: true });

  readOnlyTool(registry, "metrics_overview", "Read delivery metrics for an authorized organization.", metricsInput,
    ({ organizationId, query }, { services, actor }) => services.metrics.overview(actor, organizationId, query));
  readOnlyTool(registry, "metrics_breakdowns", "Read inbox, provider and domain delivery breakdowns.", metricsInput,
    async ({ organizationId, query }, { services, actor }) => {
      const { breakdowns, availability, dataFreshness } = await services.metrics.overview(actor, organizationId, query, "breakdowns");
      return { breakdowns, availability, dataFreshness };
    });
}
