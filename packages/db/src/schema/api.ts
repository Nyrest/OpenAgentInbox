import { index, integer, jsonb, pgTable, primaryKey, text } from "drizzle-orm/pg-core";
import { createdAt, time } from "./common";

export const rateLimitWindows = pgTable("rate_limit_windows", {
  key: text("key").primaryKey(),
  windowStart: time("window_start").notNull(),
  count: integer("count").notNull(),
});

export const apiIdempotency = pgTable("api_idempotency", {
  credentialHash: text("credential_hash").notNull(),
  method: text("method").notNull(),
  resource: text("resource").notNull(),
  keyHash: text("key_hash").notNull(),
  bodyHash: text("body_hash").notNull(),
  status: integer("status"),
  response: jsonb("response"),
  createdAt: createdAt(),
  expiresAt: time("expires_at").notNull(),
}, (table) => [
  primaryKey({ columns: [table.credentialHash, table.method, table.resource, table.keyHash] }),
  index("api_idempotency_expiration_idx").on(table.expiresAt),
]);
