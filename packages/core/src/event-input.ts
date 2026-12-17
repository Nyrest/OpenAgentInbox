import { paginationSchema } from "@openagentinbox/shared";
import { z } from "zod";
import { mailIdSchema } from "./mail-input";

const timestamp = z.iso.datetime({ offset: true });
const eventType = z.string().max(128).regex(/^[a-z][a-z\d]*(?:[._][a-z][a-z\d]*)+$/);
const organization = z.strictObject({ organizationId: mailIdSchema });
const inboxScope = organization.extend({ inboxId: mailIdSchema.optional() });

export const subscriptionListSchema = inboxScope.extend(paginationSchema.shape);
export const mcpSubscriptionListSchema = organization.extend(paginationSchema.shape);
export const eventListSchema = subscriptionListSchema.extend({
  from: timestamp.optional(), to: timestamp.optional(), eventTypes: z.array(eventType).min(1).max(50).optional(),
}).refine(({ from, to }) => !from || !to || Date.parse(from) <= Date.parse(to));
export const createSubscriptionSchema = inboxScope.extend({
  eventTypes: z.array(eventType).min(1).max(50),
  targetUrl: z.url().max(2048),
  expiresAt: timestamp,
  labelIds: z.array(mailIdSchema).min(1).max(50).optional(),
});
export const subscriptionLocatorSchema = organization.extend({ subscriptionId: mailIdSchema });
export const renewSubscriptionSchema = subscriptionLocatorSchema.extend({ expiresAt: timestamp });
export const webhookDeliveryListSchema = subscriptionLocatorSchema.extend(paginationSchema.shape);

const legacyTypes: Record<string, string> = {
  "submission.accepted": "message.sent",
  "message.scheduled": "draft.scheduled",
  "delivery.delivered": "message.delivered",
  "delivery.bounced": "message.bounced",
  "delivery.complained": "message.complained",
};
export function canonicalEventType(value: string): string {
  return Object.hasOwn(legacyTypes, value) ? legacyTypes[value]! : value;
}

export function eventTypeVariants(value: string): string[] {
  const canonical = canonicalEventType(value);
  return [canonical, ...Object.keys(legacyTypes).filter((legacy) => legacyTypes[legacy] === canonical)];
}

const metadataKeys = ["messageId", "threadId", "draftId", "scheduledId", "recipient", "status", "ruleId", "automationId"] as const;

export function eventMetadata(value: Record<string, unknown>) {
  const metadata: Partial<Record<typeof metadataKeys[number], string>> & { revision?: number } = {};
  for (const key of metadataKeys) {
    const entry = value[key];
    if (typeof entry === "string" && entry.length <= 512) metadata[key] = entry;
  }
  if (typeof value.revision === "number") metadata.revision = value.revision;
  return metadata;
}

const definitions = {
  "message.received": "A new inbound email arrived. Use the message ID to read it.",
  "message.queued": "An outgoing message entered the send queue.",
  "draft.scheduled": "A message was scheduled for sending.",
  "message.rescheduled": "The scheduled send time changed.",
  "message.cancelled": "A scheduled send was cancelled.",
  "message.sent": "The provider accepted an outgoing message. Delivery is tracked separately.",
  "message.delivered": "The provider reported delivery to a recipient.",
  "message.bounced": "The provider reported a bounce.",
  "message.complained": "The provider reported a recipient complaint.",
  "submission.failed": "Submission to the provider failed.",
  "submission.deferred": "Submission was deferred for a later attempt.",
  "submission.unknown": "The outcome of a submission is unknown.",
  "delivery.accepted": "The provider reported recipient acceptance.",
  "delivery.failed": "The provider reported a delivery failure.",
  "delivery.deferred": "The provider deferred delivery.",
  "delivery.unknown": "The provider could not confirm the delivery outcome.",
  "automation.applied": "An inbox automation rule ran.",
};

const filterId = mailIdSchema.regex(/^[^\0]+$/);
export const mcpEventFilters = z.strictObject({
  organizationId: filterId.optional().describe("Workspace ID. Specify it for accounts with multiple workspaces."),
  inboxId: filterId.optional().describe("Only events from this inbox."),
  domainId: filterId.optional().describe("Only events from inboxes on this domain."),
  labelIds: z.array(filterId).min(1).max(50).optional().describe("Match any of these message labels."),
});
export type McpEventFilters = z.infer<typeof mcpEventFilters>;
const metadataField = z.string().max(512).optional();
export const mcpEventPayload = z.strictObject({
  organizationId: z.string(), inboxId: z.string(), messageId: metadataField, threadId: metadataField,
  draftId: metadataField, scheduledId: metadataField, ruleId: metadataField, automationId: metadataField, revision: z.number().int().optional(), status: metadataField,
  recipient: metadataField, recipients: z.array(z.string().max(320)).max(100).optional(),
});
const inputSchema = z.toJSONSchema(mcpEventFilters);
const payloadSchema = z.toJSONSchema(mcpEventPayload);
export const mcpEventCatalog = Object.entries(definitions).map(([name, description]) => ({
  name, description, delivery: ["webhook", "poll", "push"], inputSchema, payloadSchema,
}));

export const mcpEventSelector = z.strictObject({
  name: eventType,
  arguments: mcpEventFilters.default({}),
});
export const mcpEventReplay = mcpEventSelector.extend({
  cursor: z.string().regex(/^(0|[1-9]\d{0,18})$/).nullish(),
  maxAgeMs: z.int().nonnegative().optional(),
});
const callback = z.strictObject({
  mode: z.literal("webhook"),
  url: z.url({ protocol: /^https$/ }).max(2048).refine((value) => {
    if (!URL.canParse(value) || value.length > 2048) return false;
    const parsed = new URL(value);
    return !parsed.username && !parsed.password && !value.includes("#");
  }),
});
export const mcpEventSubscribe = mcpEventReplay.extend({
  delivery: callback.extend({
    secret: z.string().max(94).regex(/^whsec_[A-Za-z0-9+/]+={0,2}$/).refine((value) => {
      if (value.length > 94) return false;
      const key = Buffer.from(value.slice(6), "base64");
      return key.byteLength >= 24 && key.byteLength <= 64 && key.toString("base64") === value.slice(6);
    }),
  }),
  ttlMs: z.int().positive().nullish(),
});
export const mcpEventUnsubscribe = mcpEventSelector.extend({ delivery: callback.partial({ mode: true }) });
export const mcpEventPoll = mcpEventReplay.extend({ maxEvents: z.int().positive().optional() });
export const mcpEventStream = mcpEventReplay.extend({ heartbeatMs: z.int().positive().optional() });
