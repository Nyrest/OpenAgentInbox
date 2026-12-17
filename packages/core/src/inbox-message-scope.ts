import { attachments, messageRecipients, messages, type Db } from "@openagentinbox/db";
import { and, eq, exists, isNotNull, isNull, ne, notExists, or, sql, type SQLWrapper } from "drizzle-orm";
import type { InboxFilterCriteria, InboxFolder } from "./inbox-filter-input";

function contains(column: SQLWrapper, value: string) {
  return sql`position(lower(${value}) in lower(${column})) > 0`;
}

function folderPredicate(folder: InboxFolder) {
  switch (folder) {
    case "trash": return isNotNull(messages.trashedAt);
    case "spam": return isNotNull(messages.spamAt);
    case "all": return undefined;
    case "inbox": return and(eq(messages.direction, "inbound"), isNull(messages.archivedAt));
    case "sent": return eq(messages.direction, "outbound");
    case "unread": return and(eq(messages.direction, "inbound"), isNull(messages.archivedAt), isNull(messages.readAt));
    case "starred": return eq(messages.starred, true);
    case "archived": return isNotNull(messages.archivedAt);
  }
}

export function inboxMessagePredicate(db: Db, folder: InboxFolder, criteria?: InboxFilterCriteria) {
  const recipients = criteria?.to ? db.select({ id: messageRecipients.id }).from(messageRecipients).where(and(
    eq(messageRecipients.messageId, messages.id), eq(messageRecipients.kind, "to"),
    or(contains(messageRecipients.email, criteria.to), contains(messageRecipients.name, criteria.to)),
  )) : undefined;
  const visibleAttachments = criteria?.hasAttachments === undefined ? undefined : db.select({ id: attachments.id }).from(attachments)
    .where(and(eq(attachments.messageId, messages.id), or(isNull(attachments.contentDisposition), ne(attachments.contentDisposition, "inline"))));

  return and(
    folderPredicate(folder),
    folder === "trash" || folder === "spam" ? undefined : and(isNull(messages.trashedAt), isNull(messages.spamAt)),
    criteria?.from ? or(contains(messages.fromAddress, criteria.from), contains(messages.fromName, criteria.from)) : undefined,
    recipients ? exists(recipients) : undefined,
    criteria?.subject ? contains(messages.subject, criteria.subject) : undefined,
    criteria?.unread === undefined ? undefined : criteria.unread ? isNull(messages.readAt) : isNotNull(messages.readAt),
    criteria?.starred === undefined ? undefined : eq(messages.starred, criteria.starred),
    visibleAttachments ? criteria?.hasAttachments ? exists(visibleAttachments) : notExists(visibleAttachments) : undefined,
  );
}

type RecipientPreview = { address: string; name: string | null } | null;

export const outboundRecipientPreview = sql<RecipientPreview>`case when ${messages.direction} = 'outbound' then (
  select jsonb_build_object('address', ${messageRecipients.email}, 'name', ${messageRecipients.name})
  from ${messageRecipients} where ${messageRecipients.messageId} = ${messages.id}
  order by ${messageRecipients.kind}, ${messageRecipients.position}, ${messageRecipients.id} limit 1
) end`;

export function withRecipientPreview<Row>(row: Row & { recipientPreview: RecipientPreview }) {
  const { recipientPreview, ...fields } = row;
  return { ...fields, recipientAddress: recipientPreview?.address ?? null, recipientName: recipientPreview?.name ?? null };
}
