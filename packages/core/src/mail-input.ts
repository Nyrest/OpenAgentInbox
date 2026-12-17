import { paginationSchema, ValidationError } from "@openagentinbox/shared";
import { z } from "zod";

export const mailIdSchema = z.string().min(1).max(128);
export const mailAddressSchema = z.strictObject({
  address: z.string().trim().max(320).pipe(z.email()),
  name: z.string().trim().max(256).regex(/^[^\r\n\0]*$/).optional(),
});
const recipientFields = {
  to: z.array(mailAddressSchema).max(100).optional(),
  cc: z.array(mailAddressSchema).max(100).optional(),
  bcc: z.array(mailAddressSchema).max(100).optional(),
};
export const draftRecipientSchema = z.strictObject({
  kind: z.enum(["to", "cc", "bcc"]),
  email: mailAddressSchema.shape.address,
  name: mailAddressSchema.shape.name,
});
const content = {
  subject: z.string().max(998).regex(/^[^\r\n\0]*$/).optional(),
  textBody: z.string().max(1_000_000).nullable().optional(),
  htmlBody: z.string().max(1_000_000).nullable().optional(),
};
export const messageLocatorSchema = z.strictObject({ inboxId: mailIdSchema, messageId: mailIdSchema });
const outgoingFields = {
  ...content,
  draftId: mailIdSchema.optional(),
  attachmentIds: z.array(mailIdSchema).max(100).optional(),
  idempotencyKey: z.string().trim().min(1).max(200),
};
export const sendMessageSchema = z.strictObject({ inboxId: mailIdSchema, ...recipientFields, ...outgoingFields });
export const replyMessageSchema = messageLocatorSchema.extend({ ...outgoingFields, replyAll: z.boolean().optional() });
export const forwardMessageSchema = messageLocatorSchema.extend({ ...recipientFields, ...outgoingFields });
export const messageFolderSchema = z.enum(["all", "inbox", "sent", "unread", "starred", "archived", "trash", "spam"]);
export const messageListSchema = paginationSchema.extend({
  inboxId: mailIdSchema.optional(),
  threadId: mailIdSchema.optional(),
  labelId: mailIdSchema.optional(),
  folder: messageFolderSchema.optional(),
  search: z.string().trim().min(1).max(200).optional(),
  archived: z.boolean().optional(),
  starred: z.boolean().optional(),
  unread: z.boolean().optional(),
});
export const threadListSchema = paginationSchema.extend({ inboxId: mailIdSchema.optional() });
export const threadLocatorSchema = z.strictObject({ inboxId: mailIdSchema, threadId: mailIdSchema });
export const messageStateSchema = messageLocatorSchema.extend({
  trashed: z.boolean().optional(), spam: z.boolean().optional(),
  read: z.boolean().optional(),
  archived: z.boolean().optional(),
  starred: z.boolean().optional(),
});
export const messageLabelSchema = messageLocatorSchema.extend({ labelId: mailIdSchema, assigned: z.boolean() });
export const draftLocatorSchema = z.strictObject({ inboxId: mailIdSchema, draftId: mailIdSchema });
export const draftListSchema = paginationSchema.extend({ inboxId: mailIdSchema });
const draftFields = {
  ...content,
  threadId: mailIdSchema.nullable().optional(),
  recipients: z.array(draftRecipientSchema).max(100).optional(),
};
export const createDraftSchema = z.strictObject({ inboxId: mailIdSchema, ...draftFields });
export const updateDraftSchema = draftLocatorSchema.extend({
  revision: z.number().int().positive(), ...draftFields,
});
export const sendDraftSchema = draftLocatorSchema.extend({
  revision: z.number().int().positive(), idempotencyKey: outgoingFields.idempotencyKey,
});
const scheduledDate = z.union([z.date(), z.iso.datetime({ offset: true })]).transform((value) => new Date(value));
export const scheduleDraftSchema = sendDraftSchema.extend({ scheduledAt: scheduledDate });
export const scheduleLocatorSchema = z.strictObject({ inboxId: mailIdSchema, scheduleId: mailIdSchema });
export const rescheduleDraftSchema = scheduleLocatorSchema.extend({ scheduledAt: scheduledDate });
export const attachmentLocatorSchema = z.strictObject({ inboxId: mailIdSchema, attachmentId: mailIdSchema });
export const draftAttachmentSchema = draftLocatorSchema.extend({
  filename: z.string().trim().min(1).max(255).regex(/^[^\r\n\0/\\]*$/),
  contentType: z.string().max(255).regex(/^[\w.+-]+\/[\w.+-]+$/),
  contentId: z.string().max(255).regex(/^[^\s<>]+$/).optional(),
});

export function parseMailInput<Output>(schema: z.ZodType<Output>, input: unknown): Output {
  const result = schema.safeParse(input);
  if (!result.success) throw new ValidationError("Invalid mail request");
  return result.data;
}

const cursorSchema = z.tuple([z.iso.datetime(), mailIdSchema]);
export function decodeMailCursor(cursor: string | undefined): [Date, string] | undefined {
  if (!cursor) return undefined;
  try {
    const [date, id] = cursorSchema.parse(JSON.parse(Buffer.from(cursor, "base64url").toString()));
    return [new Date(date), id];
  } catch {
    throw new ValidationError("Invalid page cursor");
  }
}

export function mailPage<T extends { id: string }>(rows: T[], limit: number, time: (row: T) => Date) {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  const nextCursor = last && rows.length > limit
    ? Buffer.from(JSON.stringify([time(last).toISOString(), last.id])).toString("base64url")
    : null;
  return { items, nextCursor };
}
