import { attachments, backgroundJobs, drafts, inboxes, messages } from "@openagentinbox/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { MailTransaction } from "./mail-storage";

export async function queueInboxStorageCleanup(tx: MailTransaction, organizationId: string, inboxId?: string) {
  const scope = and(eq(inboxes.organizationId, organizationId), inboxId ? eq(inboxes.id, inboxId) : undefined);
  await tx.select({ id: inboxes.id }).from(inboxes).where(scope).orderBy(inboxes.id).for("update");
  const deletions = tx.select({ id: inboxes.id }).from(inboxes).where(scope);
  await tx.select({ id: drafts.id }).from(drafts).where(inArray(drafts.inboxId, deletions)).orderBy(drafts.id).for("update");

  // Platform jobs survive deletion of the organization that owned the objects.
  await tx.execute(sql`
    with removed_inboxes as (${deletions})
    insert into ${backgroundJobs} (id, job_type, payload, idempotency_key)
    select gen_random_uuid()::text, 'storage.delete', jsonb_build_object('key', key), key
    from (
      select ${messages.rawStorageKey} as key from ${messages}
      where ${messages.inboxId} in (select id from removed_inboxes)
      union
      select ${attachments.storageKey} from ${attachments}
      left join ${messages} on ${messages.id} = ${attachments.messageId}
      left join ${drafts} on ${drafts.id} = ${attachments.draftId}
      where coalesce(${messages.inboxId}, ${drafts.inboxId}) in (select id from removed_inboxes)
    ) objects on conflict do nothing
  `);
}
