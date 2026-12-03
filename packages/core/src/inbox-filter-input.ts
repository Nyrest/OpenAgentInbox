import { paginationSchema } from "@openagentinbox/shared";
import { z } from "zod";
import { mailIdSchema } from "./mail-input";
import { searchQuerySchema } from "./search-input";

export const inboxFolderSchema = z.enum(["all", "inbox", "sent", "unread", "starred", "archived"]);
export type InboxFolder = z.infer<typeof inboxFolderSchema>;

export const inboxFilterCriteriaSchema = z.strictObject({
  from: z.string().trim().min(1).max(320).optional(),
  to: z.string().trim().min(1).max(320).optional(),
  subject: z.string().trim().min(1).max(200).optional(),
  unread: z.boolean().optional(),
  starred: z.boolean().optional(),
  hasAttachments: z.boolean().optional(),
});
export type InboxFilterCriteria = z.infer<typeof inboxFilterCriteriaSchema>;

export const inboxMessageListSchema = paginationSchema.extend({
  organizationId: mailIdSchema.optional(),
  inboxId: mailIdSchema.optional(),
  folder: inboxFolderSchema,
  criteria: inboxFilterCriteriaSchema.optional(),
});

export const inboxMessageSearchSchema = inboxMessageListSchema.extend({ query: searchQuerySchema.shape.query });
