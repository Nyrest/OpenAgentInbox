import { z } from "zod";

const id = z.string().min(1);
const timestamp = z.iso.datetime();

export const paginationSchema = z.object({
  cursor: z.string().min(1).max(2048).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type Pagination = z.infer<typeof paginationSchema>;
export const pageSchema = <Item extends z.ZodType>(item: Item) => z.object({
  items: z.array(item),
  nextCursor: z.string().nullable(),
});

export const providerDriverSchema = z.enum(["cloudflare", "resend", "ses"]);
export const deliveryStatusSchema = z.enum([
  "accepted", "delivered", "bounced", "complained", "deferred", "failed", "unknown",
]);
export const inboundProviderCapabilitiesSchema = z.object({
  supportsPush: z.boolean(),
  rawMessage: z.enum(["original", "when_available", "reconstructed"]),
  supportsRawMime: z.boolean(),
});
export const outboundProviderCapabilitiesSchema = z.object({
  supportsDeliveryEvents: z.boolean(),
  supportsComplaintEvents: z.boolean(),
  supportsCustomHeaders: z.boolean(),
  supportsAttachments: z.boolean(),
  supportsIdempotency: z.boolean(),
  supportsBounceEvents: z.boolean(),
  supportsRawMime: z.boolean(),
  supportsTags: z.boolean(),
  deliveryTrackingMode: z.enum(["webhook", "acceptance_only", "none"]),
});
export const providerCapabilitiesSchema = inboundProviderCapabilitiesSchema.partial()
  .extend(outboundProviderCapabilitiesSchema.partial().shape).extend({
    receive: z.boolean(), send: z.boolean(), deliveryEvents: z.boolean(),
  });
export type DeliveryStatus = z.infer<typeof deliveryStatusSchema>;
export type InboundProviderCapabilities = z.infer<typeof inboundProviderCapabilitiesSchema>;
export type OutboundProviderCapabilities = z.infer<typeof outboundProviderCapabilitiesSchema>;
export type ProviderCapabilities = z.infer<typeof providerCapabilitiesSchema>;

export const organizationSchema = z.object({ id, name: z.string(), slug: z.string(), createdAt: timestamp });
export const inboxSchema = z.object({
  id, organizationId: id, domainId: id, email: z.email({ pattern: z.regexes.rfc5322Email }), displayName: z.string().nullable(),
  signature: z.string().nullable(), active: z.boolean(), isCatchAll: z.boolean(), createdAt: timestamp, updatedAt: timestamp,
});
export const threadSchema = z.object({
  id, inboxId: id, subject: z.string(), lastMessageAt: timestamp,
});
export const messageSchema = z.object({
  id, inboxId: id, threadId: id.nullable(), messageId: z.string().nullable(),
  subaddress: z.string().nullable(),
  direction: z.enum(["inbound", "outbound"]), subject: z.string(), createdAt: timestamp,
});
export const attachmentSchema = z.object({
  id, messageId: id, filename: z.string().nullable(), contentType: z.string(),
  sizeBytes: z.number().int().nonnegative(), contentId: z.string().nullable(),
});
export type Organization = z.infer<typeof organizationSchema>;
export type Inbox = z.infer<typeof inboxSchema>;
export type Thread = z.infer<typeof threadSchema>;
export type Message = z.infer<typeof messageSchema>;
export type Attachment = z.infer<typeof attachmentSchema>;

const count = z.number().int().nonnegative();
const rate = z.number().min(0).max(1).nullable();
export const metricsSchema = z.object({
  uniqueOutboundMessages: count,
  totalRecipients: count,
  submissionAttempts: count,
  acceptedCount: count,
  deliveredCount: count,
  bouncedCount: count,
  complainedCount: count,
  deferredCount: count,
  failedCount: count,
  unknownCount: count,
  deliveryRate: rate,
  complaintRate: rate,
  inboundCount: count,
  scheduledCount: count,
  queuedCount: count,
});
export const analyticsQuerySchema = z.object({
  from: timestamp, to: timestamp, inboxId: id.optional(), domainId: id.optional(), providerId: id.optional(),
}).refine(({ from, to }) => Date.parse(from) < Date.parse(to), { path: ["to"] });
export const analyticsSchema = z.object({
  totals: metricsSchema,
  series: z.array(z.object({ start: timestamp, totals: metricsSchema })),
  updatedAt: timestamp,
});
export type Metrics = z.infer<typeof metricsSchema>;
export type Analytics = z.infer<typeof analyticsSchema>;
