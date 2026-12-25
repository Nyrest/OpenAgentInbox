import { sql } from "drizzle-orm";
import {
  bigint, boolean, check, customType, foreignKey, index, integer, jsonb,
  pgEnum, pgTable, primaryKey, real, text, unique, uniqueIndex,
} from "drizzle-orm/pg-core";
import { user } from "./auth";
import { createdAt, entityId, time, updatedAt, type JsonObject } from "./common";
import { aiProviderConfigs, providerConnections } from "./configuration";
import { inboxes } from "./inboxes";

const tsVector = customType<{ data: string }>({ dataType: () => "tsvector" });
export const direction = pgEnum("message_direction", ["inbound", "outbound"]);
export const messageStatus = pgEnum("message_status", ["received", "queued", "sending", "sent", "failed", "unknown", "cancelled"]);
export const recipientKind = pgEnum("recipient_kind", ["to", "cc", "bcc"]);
export const extractionStatus = pgEnum("extraction_status", ["pending", "completed", "unsupported", "failed"]);

export const threads = pgTable("threads", {
  id: entityId(),
  organizationId: text("organization_id").notNull(),
  inboxId: text("inbox_id").notNull(),
  subject: text("subject").notNull().default(""),
  participants: jsonb("participants").$type<string[]>().default([]).notNull(),
  lastMessageAt: time("last_message_at").defaultNow().notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  foreignKey({
    name: "thread_org_inbox_fk",
    columns: [table.organizationId, table.inboxId],
    foreignColumns: [inboxes.organizationId, inboxes.id],
  }).onDelete("cascade"),
  unique("thread_inbox_id_unique").on(table.inboxId, table.id),
  index("thread_inbox_last_message_idx").on(table.inboxId, table.lastMessageAt.desc(), table.id),
]);

export const messages = pgTable("messages", {
  id: entityId(),
  organizationId: text("organization_id").notNull(),
  inboxId: text("inbox_id").notNull(),
  threadId: text("thread_id").notNull(),
  inboundProviderConnectionId: text("inbound_provider_connection_id"),
  rawStorageKey: text("raw_storage_key").notNull(),
  rawIsOriginal: boolean("raw_is_original").default(true).notNull(),
  messageId: text("message_id"),
  deliveredMessageId: text("delivered_message_id"),
  subaddress: text("subaddress"),
  inReplyTo: text("in_reply_to"),
  references: text("references").array().notNull().default(sql`'{}'::text[]`),
  headersJson: jsonb("headers_json").$type<{ name: string; value: string }[]>().default([]).notNull(),
  fromAddress: text("from_address").notNull(),
  fromName: text("from_name"),
  replyTo: jsonb("reply_to").$type<{ address: string; name?: string }[]>().default([]).notNull(),
  recipientSearchText: text("recipient_search_text").notNull().default(""),
  subject: text("subject").notNull().default(""),
  textBody: text("text_body"),
  htmlBody: text("html_body"),
  sanitizedHtml: text("sanitized_html"),
  direction: direction("direction").notNull(),
  status: messageStatus("status").notNull(),
  readAt: time("read_at"),
  archivedAt: time("archived_at"),
  trashedAt: time("trashed_at"),
  spamAt: time("spam_at"),
  envelopeRecipient: text("envelope_recipient"),
  envelopeSender: text("envelope_sender"),
  rawSize: integer("raw_size"),
  starred: boolean("starred").default(false).notNull(),
  messageAt: time("message_at").defaultNow().notNull(),
  searchVector: tsVector("search_vector").generatedAlwaysAs(sql`
    to_tsvector('simple'::regconfig, coalesce(from_address, '') || ' ' || coalesce(from_name, '')
      || ' ' || recipient_search_text || ' ' || subject || ' ' || coalesce(text_body, ''))
  `),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  foreignKey({
    name: "message_org_inbox_fk",
    columns: [table.organizationId, table.inboxId],
    foreignColumns: [inboxes.organizationId, inboxes.id],
  }).onDelete("cascade"),
  foreignKey({
    name: "message_inbox_thread_fk",
    columns: [table.inboxId, table.threadId],
    foreignColumns: [threads.inboxId, threads.id],
  }).onDelete("cascade"),
  foreignKey({
    name: "message_org_inbound_provider_fk",
    columns: [table.organizationId, table.inboundProviderConnectionId],
    foreignColumns: [providerConnections.organizationId, providerConnections.id],
  }),
  unique("message_inbox_id_unique").on(table.inboxId, table.id),
  index("message_org_date_idx").on(table.organizationId, table.messageAt.desc(), table.id),
  index("message_inbox_date_idx").on(table.inboxId, table.messageAt.desc(), table.id),
  index("message_thread_date_idx").on(table.threadId, table.messageAt, table.id),
  index("message_header_id_idx").on(table.inboxId, sql`md5(${table.messageId})`),
  index("message_in_reply_to_idx").on(table.inboxId, sql`md5(${table.inReplyTo})`),
  index("message_references_idx").using("gin", sql`message_id_digests(${table.references})`),
  index("message_delivered_header_id_idx").on(table.inboxId, sql`md5(${table.deliveredMessageId})`).where(sql`${table.deliveredMessageId} is not null`),
  index("message_search_vector_idx").using("gin", table.searchVector),
]);

export const messageRecipients = pgTable("message_recipients", {
  id: entityId(),
  messageId: text("message_id").notNull().references(() => messages.id, { onDelete: "cascade" }),
  kind: recipientKind("kind").notNull(),
  email: text("email").notNull(),
  name: text("name"),
  position: integer("position").notNull().default(0),
}, (table) => [index("recipient_message_idx").on(table.messageId, table.kind, table.position)]);

export const labels = pgTable("labels", {
  id: entityId(),
  inboxId: text("inbox_id").notNull().references(() => inboxes.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  color: text("color"),
  createdAt: createdAt(),
}, (table) => [
  unique("label_inbox_id_unique").on(table.inboxId, table.id),
  uniqueIndex("label_inbox_name_unique").on(table.inboxId, sql`lower(${table.name})`),
]);

export const messageLabels = pgTable("message_labels", {
  inboxId: text("inbox_id").notNull(),
  messageId: text("message_id").notNull(),
  labelId: text("label_id").notNull(),
  createdAt: createdAt(),
}, (table) => [
  primaryKey({ columns: [table.messageId, table.labelId] }),
  foreignKey({
    name: "message_label_inbox_message_fk",
    columns: [table.inboxId, table.messageId],
    foreignColumns: [messages.inboxId, messages.id],
  }).onDelete("cascade"),
  foreignKey({
    name: "message_label_inbox_label_fk",
    columns: [table.inboxId, table.labelId],
    foreignColumns: [labels.inboxId, labels.id],
  }).onDelete("cascade"),
  index("message_label_label_idx").on(table.inboxId, table.labelId),
]);

type DraftRecipient = { kind: "to" | "cc" | "bcc"; email: string; name?: string };

export const drafts = pgTable("drafts", {
  id: entityId(),
  inboxId: text("inbox_id").notNull().references(() => inboxes.id, { onDelete: "cascade" }),
  authorId: text("author_id").references(() => user.id, { onDelete: "set null" }),
  threadId: text("thread_id"),
  recipients: jsonb("recipients").$type<DraftRecipient[]>().notNull().default([]),
  subject: text("subject").notNull().default(""),
  textBody: text("text_body"),
  htmlBody: text("html_body"),
  headersJson: jsonb("headers_json").$type<JsonObject>().notNull().default({}),
  revision: integer("revision").notNull().default(1),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  unique("draft_inbox_id_unique").on(table.inboxId, table.id),
  foreignKey({
    name: "draft_inbox_thread_fk",
    columns: [table.inboxId, table.threadId],
    foreignColumns: [threads.inboxId, threads.id],
  }),
  index("draft_inbox_updated_idx").on(table.inboxId, table.updatedAt.desc()),
]);

export const attachments = pgTable("attachments", {
  id: entityId(),
  messageId: text("message_id").references(() => messages.id, { onDelete: "cascade" }),
  draftId: text("draft_id").references(() => drafts.id, { onDelete: "cascade" }),
  storageKey: text("storage_key").notNull().unique(),
  filename: text("filename"),
  mimeType: text("mime_type").notNull(),
  size: bigint("size", { mode: "number" }).notNull(),
  contentId: text("content_id"),
  contentDisposition: text("content_disposition"),
  metadata: jsonb("metadata").$type<JsonObject>().default({}).notNull(),
  extractedText: text("extracted_text"),
  extractionStatus: extractionStatus("extraction_status").notNull().default("pending"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  check("attachment_owner_check", sql`num_nonnulls(${table.messageId}, ${table.draftId}) = 1`),
  check("attachment_size_check", sql`${table.size} >= 0`),
  index("attachment_message_idx").on(table.messageId),
  index("attachment_draft_idx").on(table.draftId),
]);

export const messageEmbeddings = pgTable("message_embeddings", {
  id: entityId(),
  messageId: text("message_id").notNull().references(() => messages.id, { onDelete: "cascade" }),
  aiProviderConfigId: text("ai_provider_config_id").notNull().references(() => aiProviderConfigs.id, { onDelete: "cascade" }),
  model: text("model").notNull(),
  sourceRevision: integer("source_revision").notNull().default(0),
  chunkIndex: integer("chunk_index").notNull().default(0),
  // The optional extension migration adds the generated vector projection.
  embedding: real("embedding").array().notNull(),
  createdAt: createdAt(),
}, (table) => [
  unique("message_embedding_chunk_unique").on(table.messageId, table.aiProviderConfigId, table.model, table.chunkIndex),
  index("message_embedding_config_messages_idx").on(table.aiProviderConfigId, table.messageId, table.chunkIndex),
  check("message_embedding_chunk_check", sql`${table.chunkIndex} >= 0 and cardinality(${table.embedding}) > 0`),
]);
