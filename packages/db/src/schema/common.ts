import { text, timestamp } from "drizzle-orm/pg-core";

export const entityId = () => text("id").primaryKey().$defaultFn(() => crypto.randomUUID());
export const time = (name: string) => timestamp(name, { withTimezone: true });
export const createdAt = () => time("created_at").defaultNow().notNull();
export const updatedAt = () => time("updated_at").defaultNow().notNull();
export type JsonObject = Record<string, unknown>;
