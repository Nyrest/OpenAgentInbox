import { sql } from "drizzle-orm";
import { boolean, foreignKey, index, jsonb, pgEnum, pgTable, text, unique, uniqueIndex } from "drizzle-orm/pg-core";
import { organization, user } from "./auth";
import { createdAt, entityId, updatedAt, type JsonObject } from "./common";
import { domains, providerConnections } from "./configuration";

export const inboxes = pgTable("inboxes", {
  id: entityId(),
  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  domainId: text("domain_id"),
  email: text("email").notNull(),
  displayName: text("display_name"),
  signature: text("signature"),
  inboundProviderId: text("inbound_provider_id"),
  outboundProviderId: text("outbound_provider_id"),
  active: boolean("active").notNull().default(true),
  isCatchAll: boolean("is_catch_all").notNull().default(false),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("inbox_org_email_unique").on(table.organizationId, sql`lower(${table.email})`),
  unique("inbox_org_id_unique").on(table.organizationId, table.id),
  uniqueIndex("inbox_org_catch_all_unique").on(table.organizationId).where(sql`${table.isCatchAll}`),
  index("inbox_active_inbound_provider_idx").on(table.organizationId, table.inboundProviderId)
    .where(sql`${table.active} and ${table.inboundProviderId} is not null`),
  foreignKey({
    name: "inbox_org_domain_fk",
    columns: [table.organizationId, table.domainId],
    foreignColumns: [domains.organizationId, domains.id],
  }),
  foreignKey({
    name: "inbox_org_inbound_provider_fk",
    columns: [table.organizationId, table.inboundProviderId],
    foreignColumns: [providerConnections.organizationId, providerConnections.id],
  }),
  foreignKey({
    name: "inbox_org_outbound_provider_fk",
    columns: [table.organizationId, table.outboundProviderId],
    foreignColumns: [providerConnections.organizationId, providerConnections.id],
  }),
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
  email: text("email").notNull(),
  active: boolean("active").notNull().default(true),
  createdAt: createdAt(),
}, (table) => [
  foreignKey({
    name: "inbox_alias_org_inbox_fk",
    columns: [table.organizationId, table.inboxId],
    foreignColumns: [inboxes.organizationId, inboxes.id],
  }).onDelete("cascade"),
  uniqueIndex("inbox_alias_org_email_unique").on(table.organizationId, sql`lower(${table.email})`),
  index("inbox_alias_inbox_idx").on(table.inboxId),
]);

export const ruleAction = pgEnum("rule_action", ["allow", "block"]);
export const ruleOperation = pgEnum("rule_operation", ["send", "receive", "reply"]);
export const automationAction = pgEnum("automation_action", ["forward", "reply", "label", "filter"]);

export const inboxAccessRules = pgTable("inbox_access_rules", {
  id: entityId(),
  inboxId: text("inbox_id").notNull().references(() => inboxes.id, { onDelete: "cascade" }),
  action: ruleAction("action").notNull(),
  operation: ruleOperation("operation").notNull(),
  pattern: text("pattern").notNull(),
  createdAt: createdAt(),
}, (table) => [unique("inbox_access_rule_unique").on(table.inboxId, table.operation, table.action, table.pattern)]);

export const inboxAutomationRules = pgTable("inbox_automation_rules", {
  id: entityId(),
  inboxId: text("inbox_id").notNull().references(() => inboxes.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  action: automationAction("action").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  conditions: jsonb("conditions").$type<JsonObject>().default({}).notNull(),
  options: jsonb("options").$type<JsonObject>().default({}).notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [index("automation_inbox_idx").on(table.inboxId)]);
