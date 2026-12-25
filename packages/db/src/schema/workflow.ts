import { sql } from "drizzle-orm";
import {
  bigint, check, foreignKey, index, integer, jsonb, pgEnum, pgTable, text, unique, uniqueIndex,
} from "drizzle-orm/pg-core";
import { organization } from "./auth";
import { createdAt, entityId, time, updatedAt, type JsonObject } from "./common";
import { providerConnections } from "./configuration";
import { inboxes } from "./inboxes";
import { drafts, messages } from "./mail";

export const jobStatus = pgEnum("job_status", ["pending", "running", "completed", "failed"]);

export const backgroundJobs = pgTable("background_jobs", {
  id: entityId(),
  jobType: text("job_type").notNull(),
  organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
  payload: jsonb("payload").$type<JsonObject>().notNull(),
  status: jobStatus("status").notNull().default("pending"),
  priority: integer("priority").notNull().default(0),
  runAt: time("run_at").notNull().defaultNow(),
  attempts: integer("attempts").notNull().default(0),
  maxAttempts: integer("max_attempts").notNull().default(5),
  lockedAt: time("locked_at"),
  lockedBy: text("locked_by"),
  lockToken: text("lock_token"),
  leaseExpiresAt: time("lease_expires_at"),
  lastError: text("last_error"),
  idempotencyKey: text("idempotency_key"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  check("job_attempts_check", sql`${table.maxAttempts} > 0 and ${table.attempts} between 0 and ${table.maxAttempts}`),
  check("job_lock_check", sql`(${table.status} = 'running' and num_nonnulls(${table.lockedAt}, ${table.lockedBy},
    ${table.lockToken}, ${table.leaseExpiresAt}) = 4) or (${table.status} <> 'running' and
    num_nonnulls(${table.lockedAt}, ${table.lockedBy}, ${table.lockToken}, ${table.leaseExpiresAt}) = 0)`),
  unique("job_idempotency_unique").on(table.organizationId, table.jobType, table.idempotencyKey),
  uniqueIndex("job_platform_idempotency_unique").on(table.jobType, table.idempotencyKey).where(sql`${table.organizationId} is null`),
  index("job_poll_idx").on(table.jobType, table.runAt, table.priority.desc(), table.id)
    .where(sql`${table.status} in ('pending', 'running')`),
  index("job_lease_idx").on(table.leaseExpiresAt).where(sql`${table.status} = 'running'`),
  index("job_terminal_idx").on(table.updatedAt, table.id).where(sql`${table.status} in ('completed', 'failed')`),
]);

// Compact receipts keep send idempotency independent of worker job retention.
export const outboundSendReceipts = pgTable("outbound_send_receipts", {
  jobId: text("job_id").primaryKey(),
  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  idempotencyKey: text("idempotency_key").notNull(),
  fingerprint: text("fingerprint").notNull(),
  messageId: text("message_id").notNull(),
  scheduledId: text("scheduled_id"),
}, (table) => [
  unique("send_receipt_idempotency_unique").on(table.organizationId, table.idempotencyKey),
]);

export const scheduleStatus = pgEnum("schedule_status", ["scheduled", "queued", "sent", "cancelled", "failed", "unknown"]);

export const scheduledMessages = pgTable("scheduled_messages", {
  id: entityId(),
  inboxId: text("inbox_id").notNull().references(() => inboxes.id, { onDelete: "cascade" }),
  draftId: text("draft_id"),
  messageId: text("message_id"),
  jobId: text("job_id").references(() => backgroundJobs.id, { onDelete: "set null" }),
  idempotencyKey: text("idempotency_key").notNull(),
  scheduledAt: time("scheduled_at").notNull(),
  status: scheduleStatus("status").notNull().default("scheduled"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  unique("schedule_idempotency_unique").on(table.inboxId, table.idempotencyKey),
  foreignKey({
    name: "schedule_inbox_draft_fk",
    columns: [table.inboxId, table.draftId],
    foreignColumns: [drafts.inboxId, drafts.id],
  }),
  foreignKey({
    name: "schedule_inbox_message_fk",
    columns: [table.inboxId, table.messageId],
    foreignColumns: [messages.inboxId, messages.id],
  }).onDelete("cascade"),
  index("schedule_due_idx").on(table.status, table.scheduledAt),
]);

export const deliveryStatus = pgEnum("delivery_status", ["accepted", "delivered", "bounced", "complained", "deferred", "failed", "unknown"]);
export const submissionStatus = pgEnum("submission_status", ["pending", "accepted", "deferred", "failed", "unknown"]);

export const outboundAttempts = pgTable("outbound_attempts", {
  id: entityId(),
  organizationId: text("organization_id").notNull(),
  inboxId: text("inbox_id").notNull(),
  messageId: text("message_id").notNull(),
  providerConnectionId: text("provider_connection_id").notNull(),
  attemptNumber: integer("attempt_number").notNull(),
  recipientAddresses: text("recipient_addresses").array(),
  retryConfigHash: text("retry_config_hash"),
  idempotencyKey: text("idempotency_key").notNull(),
  providerMessageId: text("provider_message_id"),
  status: submissionStatus("status").notNull().default("pending"),
  responseCode: text("response_code"),
  acceptedAt: time("accepted_at"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  foreignKey({
    name: "attempt_org_inbox_fk",
    columns: [table.organizationId, table.inboxId],
    foreignColumns: [inboxes.organizationId, inboxes.id],
  }).onDelete("cascade"),
  foreignKey({
    name: "attempt_inbox_message_fk",
    columns: [table.inboxId, table.messageId],
    foreignColumns: [messages.inboxId, messages.id],
  }).onDelete("cascade"),
  foreignKey({
    name: "attempt_org_provider_fk",
    columns: [table.organizationId, table.providerConnectionId],
    foreignColumns: [providerConnections.organizationId, providerConnections.id],
  }),
  unique("attempt_provider_id_unique").on(table.providerConnectionId, table.id),
  unique("attempt_message_number_unique").on(table.messageId, table.attemptNumber),
  unique("attempt_idempotency_unique").on(table.inboxId, table.idempotencyKey, table.attemptNumber),
  check("attempt_number_check", sql`${table.attemptNumber} > 0`),
  index("attempt_provider_message_idx").on(table.providerConnectionId, table.providerMessageId),
  index("attempt_org_created_idx").on(table.organizationId, table.createdAt),
]);

export const deliveryEvents = pgTable("delivery_events", {
  id: entityId(),
  providerConnectionId: text("provider_connection_id").notNull().references(() => providerConnections.id, { onDelete: "restrict" }),
  outboundAttemptId: text("outbound_attempt_id"),
  providerMessageId: text("provider_message_id"),
  providerEventId: text("provider_event_id").notNull(),
  providerEventType: text("provider_event_type"),
  recipientAddress: text("recipient_address"),
  status: deliveryStatus("status").notNull(),
  payload: jsonb("payload").$type<JsonObject>().default({}).notNull(),
  occurredAt: time("occurred_at").notNull(),
  createdAt: createdAt(),
}, (table) => [
  foreignKey({
    name: "delivery_provider_attempt_fk",
    columns: [table.providerConnectionId, table.outboundAttemptId],
    foreignColumns: [outboundAttempts.providerConnectionId, outboundAttempts.id],
  }).onDelete("cascade"),
  unique("delivery_event_provider_unique").on(table.providerConnectionId, table.providerEventId, table.recipientAddress).nullsNotDistinct(),
  index("delivery_attempt_idx").on(table.outboundAttemptId, table.recipientAddress, table.occurredAt),
  index("delivery_provider_occurred_idx").on(table.providerConnectionId, table.occurredAt),
]);

export const inboundDedup = pgTable("inbound_dedup", {
  id: entityId(),
  inboxId: text("inbox_id").notNull().references(() => inboxes.id, { onDelete: "cascade" }),
  messageId: text("message_id"),
  providerMessageKey: text("provider_message_key").notNull(),
  createdAt: createdAt(),
}, (table) => [
  unique("inbound_dedup_message_key_unique").on(table.inboxId, table.providerMessageKey),
  foreignKey({
    name: "dedup_inbox_message_fk",
    columns: [table.inboxId, table.messageId],
    foreignColumns: [messages.inboxId, messages.id],
  }),
]);

// A transactional counter serializes inserts within each organization. A sequence
// alone could expose a higher cursor before the preceding transaction commits.
export const eventPositions = pgTable("event_positions", {
  organizationId: text("organization_id").primaryKey().references(() => organization.id, { onDelete: "cascade" }),
  head: bigint("head", { mode: "bigint" }).notNull(),
  removedThrough: bigint("removed_through", { mode: "bigint" }).notNull().default(sql`0`),
});

export const outboxEvents = pgTable("outbox_events", {
  id: entityId(),
  // Filled by the BEFORE INSERT trigger, including writes outside Drizzle.
  position: bigint("position", { mode: "bigint" }).notNull().default(sql`0`),
  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  inboxId: text("inbox_id"),
  eventType: text("event_type").notNull(),
  metadata: jsonb("metadata").$type<JsonObject>().notNull(),
  occurredAt: time("occurred_at").defaultNow().notNull(),
  publishedAt: time("published_at"),
}, (table) => [
  foreignKey({
    name: "outbox_org_inbox_fk",
    columns: [table.organizationId, table.inboxId],
    foreignColumns: [inboxes.organizationId, inboxes.id],
  }).onDelete("cascade"),
  unique("outbox_org_id_unique").on(table.organizationId, table.id),
  unique("outbox_org_position_unique").on(table.organizationId, table.position),
  index("outbox_org_event_idx").on(table.organizationId, table.occurredAt, table.id),
  index("outbox_pending_idx").on(table.occurredAt, table.id).where(sql`${table.publishedAt} is null`),
  index("outbox_published_idx").on(table.publishedAt, table.id).where(sql`${table.publishedAt} is not null`),
]);

export const mcpEventSubscriptions = pgTable("mcp_event_subscriptions", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  principal: text("principal").notNull(),
  credentialId: text("credential_id").notNull(),
  credential: text("credential").$type<"apiKey" | "oauth">().notNull(),
  name: text("name").notNull(),
  filters: jsonb("filters").$type<JsonObject>().notNull(),
  targetUrl: text("target_url").notNull(),
  encryptedSigningSecret: text("encrypted_signing_secret").notNull(),
  previousSecret: text("previous_secret"),
  rotateUntil: time("rotate_until"),
  verifiedAt: time("verified_at").notNull(),
  expiresAt: time("expires_at").notNull(),
  revokedAt: time("revoked_at"),
  position: bigint("position", { mode: "bigint" }).notNull(),
  generation: text("generation").notNull(),
  lastDeliveryAt: time("last_delivery_at"),
  lastResponseStatus: integer("last_response_status"),
}, (table) => [
  index("mcp_event_owner_idx").on(table.principal, table.expiresAt),
  index("mcp_event_dispatch_idx").on(table.organizationId, table.position).where(sql`${table.revokedAt} is null`),
]);

export const mcpEventStreams = pgTable("mcp_event_streams", {
  id: entityId(),
  principal: text("principal").notNull(),
  requestId: text("request_id").notNull(),
  expiresAt: time("expires_at").notNull(),
}, (table) => [
  unique("mcp_stream_request_unique").on(table.principal, table.requestId),
  index("mcp_stream_expiry_idx").on(table.expiresAt),
]);

export const eventSubscriptions = pgTable("event_subscriptions", {
  id: entityId(),
  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  inboxId: text("inbox_id"),
  eventTypes: text("event_types").array().notNull(),
  filters: jsonb("filters").$type<JsonObject>().default({}).notNull(),
  targetUrl: text("target_url"),
  encryptedSigningSecret: text("encrypted_signing_secret"),
  expiresAt: time("expires_at").notNull(),
  revokedAt: time("revoked_at"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  foreignKey({
    name: "subscription_org_inbox_fk",
    columns: [table.organizationId, table.inboxId],
    foreignColumns: [inboxes.organizationId, inboxes.id],
  }).onDelete("cascade"),
  unique("subscription_org_id_unique").on(table.organizationId, table.id),
  check("subscription_target_check", sql`(${table.targetUrl} is null) = (${table.encryptedSigningSecret} is null)`),
  index("subscription_org_expiration_idx").on(table.organizationId, table.expiresAt).where(sql`${table.revokedAt} is null`),
]);

export const webhookDeliveryStatus = pgEnum("webhook_delivery_status", ["pending", "delivered", "failed"]);

export const webhookDeliveries = pgTable("webhook_deliveries", {
  id: entityId(),
  organizationId: text("organization_id").notNull(),
  eventId: text("event_id").notNull(),
  subscriptionId: text("subscription_id").notNull(),
  status: webhookDeliveryStatus("status").notNull().default("pending"),
  attemptCount: integer("attempt_count").notNull().default(0),
  nextRetryAt: time("next_retry_at").defaultNow().notNull(),
  responseStatus: integer("response_status"),
  lastError: text("last_error"),
  deliveredAt: time("delivered_at"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  foreignKey({
    name: "webhook_org_event_fk",
    columns: [table.organizationId, table.eventId],
    foreignColumns: [outboxEvents.organizationId, outboxEvents.id],
  }).onDelete("cascade"),
  foreignKey({
    name: "webhook_org_subscription_fk",
    columns: [table.organizationId, table.subscriptionId],
    foreignColumns: [eventSubscriptions.organizationId, eventSubscriptions.id],
  }).onDelete("cascade"),
  unique("webhook_event_subscription_unique").on(table.eventId, table.subscriptionId),
  index("webhook_delivery_retry_idx").on(table.nextRetryAt).where(sql`${table.status} = 'pending'`),
  index("webhook_delivery_event_idx").on(table.organizationId, table.eventId),
]);
export const workerHeartbeats = pgTable("worker_heartbeats", {
  workerId: text("worker_id").primaryKey(),
  hostname: text("hostname").notNull(),
  startedAt: time("started_at").notNull(),
  lastSeenAt: time("last_seen_at").notNull(),
});
