import { sql } from "drizzle-orm";
import { check, foreignKey, jsonb, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { member } from "./auth";
import { createdAt, entityId, updatedAt, type JsonObject } from "./common";

export const inboxFilters = pgTable("inbox_filters", {
  id: entityId(),
  organizationId: text("organization_id").notNull(),
  userId: text("user_id").notNull(),
  name: text("name").notNull(),
  criteria: jsonb("criteria").$type<JsonObject>().notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  foreignKey({
    name: "inbox_filters_membership_fk",
    columns: [table.organizationId, table.userId],
    foreignColumns: [member.organizationId, member.userId],
  }).onDelete("cascade"),
  uniqueIndex("inbox_filters_owner_name_unique").on(table.organizationId, table.userId, sql`lower(${table.name})`),
  check("inbox_filters_name_check", sql`char_length(trim(${table.name})) between 1 and 80`),
  check("inbox_filters_criteria_check", sql`jsonb_typeof(${table.criteria}) = 'object' and ${table.criteria} <> '{}'::jsonb`),
]);
