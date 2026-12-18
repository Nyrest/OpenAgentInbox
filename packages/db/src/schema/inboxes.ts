import { sql } from "drizzle-orm";
import { boolean, foreignKey, integer, index, jsonb, pgEnum, pgTable, text, unique, uniqueIndex } from "drizzle-orm/pg-core";
import { organization, user } from "./auth";
import { createdAt, entityId, updatedAt, time, type JsonObject } from "./common";
import { domains } from "./configuration";

export const inboxes = pgTable("inboxes", {
  id: entityId(),
  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  domainId: text("domain_id").notNull(),
  email: text("email").notNull(),
  displayName: text("display_name"),
  signature: text("signature"),
  active: boolean("active").notNull().default(true),
  isCatchAll: boolean("is_catch_all").notNull().default(false),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("inbox_email_unique").on(sql`lower(${table.email})`),
  unique("inbox_org_id_unique").on(table.organizationId, table.id),
  uniqueIndex("inbox_domain_catch_all_unique").on(table.domainId).where(sql`${table.isCatchAll}`),
  foreignKey({
    name: "inbox_org_domain_fk",
    columns: [table.organizationId, table.domainId],
    foreignColumns: [domains.organizationId, domains.id],
  }).onDelete("restrict"),
]);

export const inboxPermission = pgEnum("inbox_permission", ["read", "send", "manage"]);

export const inboxMembers = pgTable("inbox_members", {
  id: entityId(),
  inboxId: text("inbox_id").notNull().references(() => inboxes.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  permission: inboxPermission("permission").notNull(),
  createdAt: createdAt(),
}, (table) => [
  unique("inbox_member_unique").on(table.inboxId, table.userId),
  index("inbox_member_user_idx").on(table.userId),
]);

export const inboxAliases = pgTable("inbox_aliases", {
  id: entityId(),
  organizationId: text("organization_id").notNull(),
  inboxId: text("inbox_id").notNull(),
  domainId: text("domain_id").notNull(),
  email: text("email").notNull(),
  active: boolean("active").notNull().default(true),
  createdAt: createdAt(),
}, (table) => [
  foreignKey({
    name: "inbox_alias_org_inbox_fk",
    columns: [table.organizationId, table.inboxId],
    foreignColumns: [inboxes.organizationId, inboxes.id],
  }).onDelete("cascade"),
  foreignKey({
    name: "inbox_alias_org_domain_fk",
    columns: [table.organizationId, table.domainId],
    foreignColumns: [domains.organizationId, domains.id],
  }).onDelete("restrict"),
  uniqueIndex("inbox_alias_email_unique").on(sql`lower(${table.email})`),
  index("inbox_alias_inbox_idx").on(table.inboxId),
]);

export const ruleAction = pgEnum("rule_action", ["allow", "block"]);
export const ruleOperation = pgEnum("rule_operation", ["send", "receive", "reply"]);

export const inboxAccessRules = pgTable("inbox_access_rules", {
  id: entityId(),
  inboxId: text("inbox_id").notNull().references(() => inboxes.id, { onDelete: "cascade" }),
  action: ruleAction("action").notNull(),
  operation: ruleOperation("operation").notNull(),
  pattern: text("pattern").notNull(),
  createdAt: createdAt(),
}, (table) => [unique("inbox_access_rule_unique").on(table.inboxId, table.operation, table.action, table.pattern)]);

export const automations = pgTable("automations", {
  id: entityId(),
  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  position: integer("position").notNull(),
  inboxIds: text("inbox_ids").array(),
  trigger: jsonb("trigger").$type<JsonObject>().notNull(),
  actions: jsonb("actions").$type<JsonObject[]>().notNull(),
  stopProcessing: boolean("stop_processing").default(false).notNull(),
  revision: integer("revision").default(1).notNull(),
  migrated: boolean("migrated").default(false).notNull(),
  createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  unique("automation_org_position").on(table.organizationId, table.position),
  unique("automation_org_id").on(table.organizationId, table.id),
]);

export type ActionResult = { type: "decision"; error: "decision_unavailable"; actionId?: never; status?: never } | {
  actionId: string; type: string; status: "done" | "queued" | "skipped" | "failed"; error?: string;
};

export const automationRuns = pgTable("automation_runs", {
  id: entityId(),
  organizationId: text("organization_id").notNull(),
  automationId: text("automation_id").notNull(),
  revision: integer("revision").notNull(),
  messageId: text("message_id"),
  inboxId: text("inbox_id").notNull(),
  status: text("status", { enum: ["applied", "partial", "failed", "dropped"] }).notNull(),
  actionResults: jsonb("action_results").$type<ActionResult[]>().notNull(),
  createdAt: createdAt(),
}, (t) => [
  foreignKey({ columns: [t.organizationId, t.automationId], foreignColumns: [automations.organizationId, automations.id] }).onDelete("cascade"),
  foreignKey({ columns: [t.organizationId, t.inboxId], foreignColumns: [inboxes.organizationId, inboxes.id] }).onDelete("cascade"),
  uniqueIndex("automation_message_unique").on(t.automationId, t.messageId).where(sql`${t.messageId} is not null`),
  index("automation_runs_activity").on(t.automationId, t.createdAt, t.id),
]);
