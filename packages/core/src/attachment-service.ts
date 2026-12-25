import { ATTACHMENT_EXTRACT_JOB, attachments, backgroundJobs, drafts, messages, type Db } from "@openagentinbox/db";
import { extractAttachmentText, limitMimeSource, MimeSizeLimitError } from "@openagentinbox/mail-engine";
import { NotFoundError, PayloadTooLargeError, ValidationError } from "@openagentinbox/shared";
import type { AttachmentBody, AttachmentStorage } from "@openagentinbox/storage";
import type { ActorContext } from "@openagentinbox/shared";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import type { z } from "zod";
import type { AuthzService } from "./authz";
import { attachmentLocatorSchema, draftAttachmentSchema, messageLocatorSchema, parseMailInput } from "./mail-input";
import { attachmentMetadata, discardUnreferenced, inlineAttachmentPath, storagePath, type MailTransaction } from "./mail-storage";

export { ATTACHMENT_EXTRACT_JOB };
export const STORAGE_DELETE_JOB = "mail.storage.delete";

type AttachmentLocator = z.input<typeof attachmentLocatorSchema>;
type DraftAttachmentInput = z.input<typeof draftAttachmentSchema>;
type MailJob = typeof backgroundJobs.$inferSelect;

// The platform job survives organization removal. Only an unclaimed job may
// transfer ownership, even if a cleanup worker failed and requeued it.
export async function stageUploads(db: Db, organizationId: string, keys: string[]) {
  const id = crypto.randomUUID();
  const unclaimed = and(eq(backgroundJobs.id, id), eq(backgroundJobs.status, "pending"), eq(backgroundJobs.attempts, 0));
  await db.insert(backgroundJobs).values({
    id, jobType: STORAGE_DELETE_JOB, payload: { organizationId, keys },
    runAt: sql`now() + interval '24 hours'`, maxAttempts: 24,
  });
  return {
    async add(key: string) {
      keys.push(key);
      const [updated] = await db.update(backgroundJobs).set({ payload: { organizationId, keys } })
        .where(unclaimed).returning({ id: backgroundJobs.id });
      if (!updated) throw new Error("Staged upload expired");
    },
    async commit(tx: MailTransaction) {
      const [removed] = await tx.delete(backgroundJobs).where(unclaimed).returning({ id: backgroundJobs.id });
      if (!removed) throw new Error("Staged upload expired");
    },
    async discard(storage: AttachmentStorage) {
      // Wait for an uncertain commit before attempting immediate cleanup.
      const [cleanup] = await db.select({ id: backgroundJobs.id }).from(backgroundJobs)
        .where(eq(backgroundJobs.id, id)).for("update").catch(() => []);
      if (cleanup) await discardUnreferenced({ db, storage }, keys);
    },
  };
}

export class AttachmentService {
  constructor(private readonly db: Db, private readonly authz: AuthzService, private readonly storage: AttachmentStorage) {}

  async list(actor: ActorContext, input: z.input<typeof messageLocatorSchema>) {
    const { inboxId, messageId } = parseMailInput(messageLocatorSchema, input);
    await this.authz.requireInbox(actor, inboxId, "read", "attachments:read");
    const [message] = await this.db.select({ id: messages.id }).from(messages)
      .where(and(eq(messages.inboxId, inboxId), eq(messages.id, messageId)));
    if (!message) throw new NotFoundError();
    return this.db.select(attachmentMetadata).from(attachments).where(eq(attachments.messageId, message.id))
      .orderBy(attachments.createdAt, attachments.id);
  }

  async uploadDraft(actor: ActorContext, input: DraftAttachmentInput, body: AttachmentBody) {
    const data = parseMailInput(draftAttachmentSchema, input);
    const { organizationId } = await this.authz.requireInbox(actor, data.inboxId, "send", "drafts:manage");
    const draftScope = and(eq(drafts.id, data.draftId), eq(drafts.inboxId, data.inboxId));
    const [exists] = await this.db.select({ id: drafts.id }).from(drafts).where(draftScope);
    if (!exists) throw new NotFoundError();
    const id = crypto.randomUUID();
    const key = storagePath(organizationId, data.inboxId, `attachment/${id}`);
    const staged = await stageUploads(this.db, organizationId, [key]);
    try {
      const stored = await this.storage.upload(key, limitMimeSource(body, 40 * 1024 * 1024), { contentType: data.contentType });
      return await this.db.transaction(async (tx) => {
        await this.authz.requireInbox(actor, data.inboxId, "send", "drafts:manage", tx);
        const [updated] = await tx.update(drafts).set({ revision: sql`${drafts.revision} + 1`, updatedAt: new Date() })
          .where(draftScope).returning({ revision: drafts.revision });
        if (!updated) throw new NotFoundError();
        const [count] = await tx.select({ total: sql<number>`count(*)::int` }).from(attachments)
          .where(eq(attachments.draftId, data.draftId));
        if ((count?.total ?? 0) >= 100) throw new ValidationError("A draft can contain up to 100 attachments");
        await staged.commit(tx);
        const [attachment] = await tx.insert(attachments).values({
          id, draftId: data.draftId, filename: data.filename, mimeType: data.contentType, size: stored.sizeBytes,
          storageKey: key, contentId: data.contentId, contentDisposition: data.contentId ? "inline" : "attachment",
        }).returning(attachmentMetadata);
        return { attachment, revision: updated.revision };
      });
    } catch (error) {
      await staged.discard(this.storage);
      if (error instanceof MimeSizeLimitError) throw new PayloadTooLargeError();
      if (error instanceof RangeError) throw new ValidationError("Attachment exceeds the upload size limit");
      throw error;
    }
  }

  async download(actor: ActorContext, input: AttachmentLocator | { attachmentId: string }) {
    const { key, attachment } = await this.requireAttachment(actor, input);
    return { attachment, body: await this.storage.download(key), inline: !!inlineAttachmentPath(attachment.id, attachment.contentType) };
  }

  async readRange(
    actor: ActorContext,
    input: AttachmentLocator & { includeContent: boolean; offset: number; length: number },
    signal?: AbortSignal,
  ) {
    const { key, attachment } = await this.requireAttachment(actor, input);
    const length = Math.min(input.length, attachment.sizeBytes - input.offset);
    if (!input.includeContent || length <= 0) return { attachment, length: 0 };
    const body = await this.storage.download(key, { signal, range: { start: input.offset, end: input.offset + length - 1 } });
    return { attachment, length, body };
  }

  private async requireAttachment(actor: ActorContext, input: AttachmentLocator | { attachmentId: string }) {
    const [owner] = await this.db.select({
      ...attachmentMetadata,
      key: attachments.storageKey,
      inboxId: sql<string>`coalesce(${messages.inboxId}, ${drafts.inboxId})`,
    }).from(attachments).leftJoin(messages, eq(messages.id, attachments.messageId))
      .leftJoin(drafts, eq(drafts.id, attachments.draftId)).where(eq(attachments.id, input.attachmentId));
    if (!owner || ("inboxId" in input && input.inboxId !== owner.inboxId)) throw new NotFoundError();
    await this.authz.requireInbox(actor, owner.inboxId, owner.draftId ? "send" : "read",
      owner.draftId ? "drafts:manage" : "attachments:read");
    const { key, inboxId: _inboxId, ...attachment } = owner;
    return { key, attachment };
  }

  async removeDraft(actor: ActorContext, input: AttachmentLocator) {
    const data = parseMailInput(attachmentLocatorSchema, input);
    return this.db.transaction(async (tx) => {
      const { organizationId } = await this.authz.requireInbox(actor, data.inboxId, "send", "drafts:manage", tx);
      const [owner] = await tx.select({ id: drafts.id }).from(drafts).innerJoin(attachments, eq(attachments.draftId, drafts.id))
        .where(and(eq(drafts.inboxId, data.inboxId), eq(attachments.id, data.attachmentId)));
      if (!owner) throw new NotFoundError();
      const [updated] = await tx.update(drafts).set({ revision: sql`${drafts.revision} + 1`, updatedAt: new Date() })
        .where(eq(drafts.id, owner.id)).returning({ revision: drafts.revision });
      const [removed] = await tx.delete(attachments)
        .where(and(eq(attachments.id, data.attachmentId), eq(attachments.draftId, owner.id)))
        .returning({ key: attachments.storageKey });
      if (!updated || !removed) throw new NotFoundError();
      await tx.insert(backgroundJobs).values({
        jobType: STORAGE_DELETE_JOB, payload: { key: removed.key, organizationId }, idempotencyKey: removed.key,
      }).onConflictDoNothing();
      return { revision: updated.revision };
    });
  }

  async processExtraction(job: MailJob, signal?: AbortSignal): Promise<void> {
    if (job.jobType !== ATTACHMENT_EXTRACT_JOB || typeof job.payload.attachmentId !== "string" || !job.organizationId) return;
    const [attachment] = await this.db.select({
      key: attachments.storageKey, mimeType: attachments.mimeType, filename: attachments.filename, size: attachments.size,
    }).from(attachments).innerJoin(messages, eq(messages.id, attachments.messageId)).where(and(
      eq(attachments.id, job.payload.attachmentId), eq(messages.organizationId, job.organizationId),
      eq(attachments.extractionStatus, "pending"),
    ));
    if (!attachment) return;
    const result = await extractAttachmentText(await this.storage.download(attachment.key, { signal }), attachment);
    signal?.throwIfAborted();
    await this.db.update(attachments)
      .set({ extractionStatus: result.status, extractedText: result.text, updatedAt: new Date() })
      .where(and(eq(attachments.id, job.payload.attachmentId), eq(attachments.extractionStatus, "pending")));
  }

  async processStorageDelete(job: MailJob): Promise<void> {
    const organizationId = job.organizationId ?? job.payload.organizationId;
    if (job.jobType !== STORAGE_DELETE_JOB || typeof organizationId !== "string") return;
    const prefix = `mail/${encodeURIComponent(organizationId)}/`;
    const keys = (Array.isArray(job.payload.keys) ? job.payload.keys : [job.payload.key])
      .filter((key): key is string => typeof key === "string" && key.startsWith(prefix));
    if (!keys.length) return;
    // Drafts own their objects through the same attachments table as messages.
    const stageKey = sql<string>`${backgroundJobs.payload}->>'stageKey'`;
    const referenced = await this.db.select({ key: attachments.storageKey }).from(attachments)
      .where(inArray(attachments.storageKey, keys))
      .unionAll(this.db.select({ key: messages.rawStorageKey }).from(messages).where(inArray(messages.rawStorageKey, keys)))
      .unionAll(this.db.select({ key: stageKey }).from(backgroundJobs)
        .where(and(ne(backgroundJobs.jobType, STORAGE_DELETE_JOB), inArray(stageKey, keys))));
    const live = new Set(referenced.map(row => row.key));
    for (const key of keys) if (!live.has(key)) await this.storage.delete(key);
  }
}
