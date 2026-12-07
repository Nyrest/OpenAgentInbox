import { sql } from "drizzle-orm";
import { index, jsonb, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { organization, user } from "./auth";
import { createdAt, time, type JsonObject } from "./common";

export const notifications = pgTable("notifications", {
  id: uuid("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),
  data: jsonb("data").$type<JsonObject>().notNull(),
  readAt: time("read_at"),
  createdAt: createdAt(),
}, (table) => [
  index("notifications_user_created_idx").on(table.userId, table.createdAt.desc()),
  index("notifications_user_unread_idx").on(table.userId).where(sql`${table.readAt} is null`),
]);
