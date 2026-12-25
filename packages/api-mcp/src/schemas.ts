import { domainLinkInputSchema } from "@openagentinbox/core";
import {
  attachmentSchema, inboxSchema, messageSchema, metricsSchema, providerCapabilitiesSchema, providerDriverSchema, threadSchema,
} from "@openagentinbox/shared";
import { z } from "zod";

const id = z.string();
const date = z.iso.datetime();
const bodyText = z.string().nullable();
export const labels = z.object({ id, name: z.string(), color: z.string().nullable() });
export const inbox = inboxSchema;
export const thread = threadSchema.extend({
  organizationId: id, participants: z.array(z.string()), createdAt: date, updatedAt: date,
});
export const summary = messageSchema.extend({
  organizationId: id,
  fromAddress: z.string(), fromName: z.string().nullable(),
  status: z.enum(["received", "queued", "sending", "sent", "failed", "unknown", "cancelled"]),
  trashedAt: date.nullable(), spamAt: date.nullable(), readAt: date.nullable(), archivedAt: date.nullable(), starred: z.boolean(),
  messageAt: date, updatedAt: date,
});
export const attachment = attachmentSchema.extend({
  messageId: id.nullable(), draftId: id.nullable(),
  contentDisposition: z.string().nullable(),
  extractionStatus: z.enum(["pending", "completed", "unsupported", "failed"]),
  extractedText: bodyText.describe("Extracted attachment text. Null without attachments:read."),
});
const address = z.object({ address: z.string(), name: z.string().optional() });
const recipient = z.object({
  kind: z.enum(["to", "cc", "bcc"]),
  email: z.string(), name: z.string().nullable().optional(),
});
export const detail = summary.extend({
  responseCode: z.string().optional(),
  deliveryIssue: z.object({ state: z.literal("retrying") }).optional(),
  textBody: bodyText, sanitizedHtml: bodyText, rawIsOriginal: z.boolean(),
  headers: z.array(z.object({ name: z.string(), value: z.string() })),
  references: z.array(z.string()), inReplyTo: z.string().nullable(), replyTo: z.array(address),
  attachments: z.array(attachment), recipients: z.array(recipient), labels: z.array(labels),
});
export const draft = z.object({
  id, inboxId: id, authorId: id.nullable(), threadId: id.nullable(),
  subject: z.string(), textBody: bodyText, htmlBody: bodyText,
  recipients: z.array(recipient), revision: z.number().int(),
  createdAt: date, updatedAt: date,
});
export const schedule = z.object({
  id, inboxId: id, draftId: id.nullable(), messageId: id.nullable(),
  scheduledAt: date, status: z.enum(["scheduled", "queued", "sent", "cancelled", "failed", "unknown"]),
  createdAt: date, updatedAt: date,
});
export const sendReceipt = z.object({
  messageId: id, scheduledId: id.nullable(), duplicate: z.boolean(),
});
export const domain = z.object({
  id, organizationId: id, name: z.string(), status: z.enum(["pending", "verified", "failed"]),
  providerId: id.nullable().describe("Shared service, or null for unlinked and split routes."),
  subaddressing: z.boolean(),
  receiveProviderId: id.nullable(), sendProviderId: id.nullable(),
  cloudflareZoneId: id.nullable(), lastVerifiedAt: date.nullable(), createdAt: date, updatedAt: date,
});
export const setDomainProviders = domainLinkInputSchema.extend({
  manual: domainLinkInputSchema.shape.manual.describe("Read-only setup for Resend or SES. Cloudflare requires automatic setup."),
  providerId: domainLinkInputSchema.shape.providerId.describe("Receiving provider, also used for sending when supported and sendProviderId is omitted. Pass null to unlink."),
  sendProviderId: domainLinkInputSchema.shape.sendProviderId.describe("Explicit sending provider. Pass null to disable sending."),
});
const providerHealth = z.enum(["unknown", "healthy", "unhealthy"]);
export const provider = z.object({
  id, organizationId: id, name: z.string(), driver: providerDriverSchema,
  capabilities: providerCapabilitiesSchema, enabled: z.boolean(),
  fields: z.record(z.string(), z.string()), configuredSecretFields: z.array(z.string()),
  domains: z.array(z.object({ id, name: z.string(), role: z.enum(["receive", "send"]) })),
  health: providerHealth, lastHealthCheckAt: date.nullable(), archivedAt: date.nullable(), createdAt: date, updatedAt: date,
});
export const event = z.object({
  id, organizationId: id, inboxId: id.nullable(), eventType: z.string(), occurredAt: date,
  metadata: z.record(z.string(), z.unknown()),
});
export const subscription = z.object({
  id, organizationId: id, inboxId: id.nullable(), eventTypes: z.array(z.string()),
  targetUrl: z.url().nullable(), expiresAt: date, revokedAt: date.nullable(), createdAt: date, updatedAt: date,
});
export const metricsAvailability = z.object({ delivery: z.boolean(), complaints: z.boolean() });
export const metricsSummary = z.object({
  from: date, to: date, updatedAt: date, totals: metricsSchema, availability: metricsAvailability,
  dataFreshness: date.nullable(),
  comparison: z.object({ from: date, to: date, totals: metricsSchema, availability: metricsAvailability }),
});
export const timeSeries = z.object({
  from: date, to: date, updatedAt: date, granularity: z.enum(["hour", "day"]),
  series: z.array(z.object({ start: date, totals: metricsSchema })),
});
const breakdown = z.object({ id, totals: metricsSchema, availability: metricsAvailability });
export const metricBreakdowns = z.object({
  from: date, to: date, updatedAt: date,
  breakdowns: z.object({
    organization: z.array(breakdown), inbox: z.array(breakdown), domain: z.array(breakdown),
    provider: z.array(breakdown.extend({ provider: z.object({
      id, name: z.string(), driver: providerDriverSchema, health: providerHealth, lastHealthCheckAt: date.nullable(),
    }).nullable() })),
  }),
});
export const openObject = z.record(z.string(), z.unknown());
