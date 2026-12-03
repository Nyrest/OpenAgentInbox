import { sql } from "drizzle-orm";
import { customType, index, integer, pgTable, text } from "drizzle-orm/pg-core";
import { updatedAt } from "./common";
import { messages } from "./mail";

const tsVector = customType<{ data: string }>({ dataType: () => "tsvector" });

export const messageSearchDocuments = pgTable("message_search_documents", {
  messageId: text("message_id").primaryKey().references(() => messages.id, { onDelete: "cascade" }),
  documentText: text("document_text").notNull(),
  revision: integer("revision").default(1).notNull(),
  searchVector: tsVector("search_vector").generatedAlwaysAs(sql`to_tsvector('simple'::regconfig, document_text)`),
  updatedAt: updatedAt(),
}, (table) => [
  index("message_search_documents_vector_idx").using("gin", table.searchVector),
]);
