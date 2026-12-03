import { attachments, backgroundJobs, drafts, inboxes, messages, outboxEvents, scheduledMessages, threads, type Db } from "@openagentinbox/db";
import { ConflictError, ForbiddenError, NotFoundError, paginationSchema, ValidationError, type ActorContext } from "@openagentinbox/shared";
import { and, asc, desc, eq, getTableColumns, gt, lt, or, sql } from "drizzle-orm";
import type { z } from "zod";
import type { AuthzService } from "./authz";
import { STORAGE_DELETE_JOB } from "./attachment-service";
import { visibleInboxPredicate } from "./inbox-service";
import {
  createDraftSchema, decodeMailCursor, draftListSchema, draftLocatorSchema, mailIdSchema, mailPage, parseMailInput, rescheduleDraftSchema,
  scheduleDraftSchema, scheduleLocatorSchema, sendDraftSchema, updateDraftSchema,
} from "./mail-input";
import { attachmentMetadata, type MailTransaction } from "./mail-storage";
import type { MessageService } from "./message-service";
import { findQueueReceipt, mailFingerprint, MAIL_SEND_JOB } from "./outbound-mail";

type DraftLocator = z.input<typeof draftLocatorSchema>;
const { headersJson: _headersJson, ...draftFields } = getTableColumns(drafts);

export const inboxDraftListSchema = paginationSchema.extend({
  organizationId: mailIdSchema.optional(),
  inboxId: mailIdSchema.optional(),
});

export class DraftService {
  constructor(private readonly db: Db, private readonly authz: AuthzService, private readonly messages: MessageService) {}

  async list(actor: ActorContext, input: z.input<typeof draftListSchema>) {
    const data = parseMailInput(draftListSchema, input);
    await this.authz.requireInbox(actor, data.inboxId, "send", "drafts:manage");
    const cursor = decodeMailCursor(data.cursor);
    const rows = await this.db.select(draftFields).from(drafts).where(and(eq(drafts.inboxId, data.inboxId),
      cursor ? or(lt(drafts.updatedAt, cursor[0]), and(eq(drafts.updatedAt, cursor[0]), lt(drafts.id, cursor[1]))) : undefined,
    )).orderBy(desc(drafts.updatedAt), desc(drafts.id)).limit(data.limit + 1);
    return mailPage(rows, data.limit, (row) => row.updatedAt);
  }

  async listInboxDrafts(actor: ActorContext, input: z.input<typeof inboxDraftListSchema>) {
    const data = parseMailInput(inboxDraftListSchema, input);
    const scope = await this.inboxListScope(actor, data);
    const cursor = decodeMailCursor(data.cursor);
    const rows = await this.db.select({
      id: drafts.id, inboxId: drafts.inboxId, recipients: drafts.recipients, subject: drafts.subject, updatedAt: drafts.updatedAt,
    }).from(drafts)
      .innerJoin(inboxes, eq(inboxes.id, drafts.inboxId))
      .where(and(scope,
        cursor ? or(lt(drafts.updatedAt, cursor[0]), and(eq(drafts.updatedAt, cursor[0]), lt(drafts.id, cursor[1]))) : undefined,
      )).orderBy(desc(drafts.updatedAt), desc(drafts.id)).limit(data.limit + 1);
    return mailPage(rows, data.limit, (row) => row.updatedAt);
  }

  async get(actor: ActorContext, input: DraftLocator) {
    const data = parseMailInput(draftLocatorSchema, input);
    await this.authz.requireInbox(actor, data.inboxId, "send", "drafts:manage");
    const [draft] = await this.db.select(draftFields).from(drafts).where(this.scope(data));
    if (!draft) throw new NotFoundError();
    const parts = await this.db.select(attachmentMetadata).from(attachments).where(eq(attachments.draftId, draft.id))
      .orderBy(attachments.createdAt, attachments.id);
    return { ...draft, attachments: parts };
  }

  async create(actor: ActorContext, input: z.input<typeof createDraftSchema>) {
    const data = parseMailInput(createDraftSchema, input);
    return this.db.transaction(async (tx) => {
      await this.authz.requireInbox(actor, data.inboxId, "send", "drafts:manage", tx);
      await this.validateThread(tx, data.inboxId, data.threadId);
      const [draft] = await tx.insert(drafts).values({ ...data, authorId: actor.userId, updatedAt: new Date() }).returning(draftFields);
      if (!draft) throw new Error("Draft insertion returned no row");
      return draft;
    });
  }

  async update(actor: ActorContext, input: z.input<typeof updateDraftSchema>) {
    const { inboxId, draftId, revision, ...data } = parseMailInput(updateDraftSchema, input);
    return this.db.transaction(async (tx) => {
      await this.authz.requireInbox(actor, inboxId, "send", "drafts:manage", tx);
      await this.validateThread(tx, inboxId, data.threadId);
      const scope = this.scope({ inboxId, draftId });
      const [updated] = await tx.update(drafts).set({
        ...data, revision: sql`${drafts.revision} + 1`, updatedAt: new Date(),
      }).where(and(scope, eq(drafts.revision, revision))).returning(draftFields);
      if (updated) return updated;
      const [exists] = await tx.select({ id: drafts.id }).from(drafts).where(scope);
      if (!exists) throw new NotFoundError();
      throw new ConflictError("Draft changed");
    });
  }

  async remove(actor: ActorContext, input: DraftLocator): Promise<void> {
    const data = parseMailInput(draftLocatorSchema, input);
    await this.db.transaction(async (tx) => {
      const { organizationId } = await this.authz.requireInbox(actor, data.inboxId, "send", "drafts:manage", tx);
      const [draft] = await tx.select({ id: drafts.id }).from(drafts).where(this.scope(data)).for("update");
      if (!draft) throw new NotFoundError();
      const parts = await tx.select({ key: attachments.storageKey }).from(attachments).where(eq(attachments.draftId, draft.id));
      if (parts.length) await tx.insert(backgroundJobs).values(parts.map(({ key }) => ({
        jobType: STORAGE_DELETE_JOB, payload: { key, organizationId }, idempotencyKey: key,
      }))).onConflictDoNothing();
      await tx.update(scheduledMessages).set({ draftId: null }).where(and(
        eq(scheduledMessages.inboxId, data.inboxId), eq(scheduledMessages.draftId, draft.id),
      ));
      await tx.delete(drafts).where(this.scope(data));
    });
  }

  send(actor: ActorContext, input: z.input<typeof sendDraftSchema>) {
    return this.queue(actor, parseMailInput(sendDraftSchema, input));
  }

  schedule(actor: ActorContext, input: z.input<typeof scheduleDraftSchema>) {
    return this.queue(actor, parseMailInput(scheduleDraftSchema, input));
  }

  async listScheduled(actor: ActorContext, input: z.input<typeof draftListSchema>) {
    const data = parseMailInput(draftListSchema, input);
    await this.authz.requireInbox(actor, data.inboxId, "send", "drafts:manage");
    const cursor = decodeMailCursor(data.cursor);
    const rows = await this.db.select().from(scheduledMessages).where(and(eq(scheduledMessages.inboxId, data.inboxId),
      cursor ? or(lt(scheduledMessages.scheduledAt, cursor[0]),
        and(eq(scheduledMessages.scheduledAt, cursor[0]), lt(scheduledMessages.id, cursor[1]))) : undefined,
    )).orderBy(desc(scheduledMessages.scheduledAt), desc(scheduledMessages.id)).limit(data.limit + 1);
    return mailPage(rows, data.limit, (row) => row.scheduledAt);
  }

  async listInboxScheduledMessages(actor: ActorContext, input: z.input<typeof inboxDraftListSchema>) {
    const data = parseMailInput(inboxDraftListSchema, input);
    const scope = await this.inboxListScope(actor, data);
    const cursor = decodeMailCursor(data.cursor);
    const rows = await this.db.select({ ...getTableColumns(scheduledMessages), subject: messages.subject })
      .from(scheduledMessages)
      .innerJoin(inboxes, eq(inboxes.id, scheduledMessages.inboxId))
      .leftJoin(messages, and(eq(messages.id, scheduledMessages.messageId), eq(messages.inboxId, scheduledMessages.inboxId)))
      .where(and(scope, eq(scheduledMessages.status, "scheduled"),
        cursor ? or(gt(scheduledMessages.scheduledAt, cursor[0]),
          and(eq(scheduledMessages.scheduledAt, cursor[0]), gt(scheduledMessages.id, cursor[1]))) : undefined,
      )).orderBy(asc(scheduledMessages.scheduledAt), asc(scheduledMessages.id)).limit(data.limit + 1);
    return mailPage(rows, data.limit, (row) => row.scheduledAt);
  }

  private async inboxListScope(actor: ActorContext, { organizationId, inboxId }: z.input<typeof inboxDraftListSchema>) {
    this.authz.requireScope(actor, "drafts:manage");
    if (inboxId) {
      const inbox = await this.authz.requireInbox(actor, inboxId, "send", "drafts:manage");
      if (organizationId && organizationId !== inbox.organizationId) throw new ForbiddenError();
    }
    return and(visibleInboxPredicate(actor, organizationId, "send"), inboxId ? eq(inboxes.id, inboxId) : undefined);
  }

  async reschedule(actor: ActorContext, input: z.input<typeof rescheduleDraftSchema>) {
    const data = parseMailInput(rescheduleDraftSchema, input);
    if (data.scheduledAt <= new Date()) throw new ValidationError("Schedule must be in the future");
    return this.changeSchedule(actor, data, data.scheduledAt);
  }

  cancel(actor: ActorContext, input: z.input<typeof scheduleLocatorSchema>) {
    return this.changeSchedule(actor, parseMailInput(scheduleLocatorSchema, input));
  }

  private async changeSchedule(actor: ActorContext, input: z.input<typeof scheduleLocatorSchema>, next?: Date) {
    return this.db.transaction(async (tx) => {
      const { organizationId } = await this.authz.requireInbox(actor, input.inboxId, "send", "drafts:manage", tx);
      const scope = and(eq(scheduledMessages.inboxId, input.inboxId), eq(scheduledMessages.id, input.scheduleId));
      const [schedule] = await tx.select().from(scheduledMessages).where(scope);
      if (!schedule?.jobId || !schedule.messageId) throw new NotFoundError();
      const [job] = await tx.select().from(backgroundJobs).where(and(
        eq(backgroundJobs.id, schedule.jobId), eq(backgroundJobs.organizationId, organizationId),
        eq(backgroundJobs.jobType, MAIL_SEND_JOB),
      )).for("update");
      const [current] = await tx.select().from(scheduledMessages).where(scope).for("update");
      if (!job || !current) throw new NotFoundError();
      if (current.status === "cancelled" && !next) return current;
      if (job.status !== "pending" || current.status !== "scheduled") {
        throw new ConflictError("Scheduled message is already being processed");
      }
      const now = new Date();
      await tx.update(backgroundJobs).set(next ? { runAt: next, updatedAt: now } : { status: "completed", updatedAt: now })
        .where(eq(backgroundJobs.id, job.id));
      const [updated] = await tx.update(scheduledMessages).set(next
        ? { scheduledAt: next, updatedAt: now } : { status: "cancelled", updatedAt: now }).where(scope).returning();
      if (!next) await tx.update(messages).set({ status: "cancelled", archivedAt: now, updatedAt: now })
        .where(and(eq(messages.id, schedule.messageId), eq(messages.inboxId, input.inboxId), eq(messages.status, "queued")));
      await tx.insert(outboxEvents).values({
        organizationId, inboxId: input.inboxId, eventType: next ? "message.rescheduled" : "message.cancelled",
        metadata: { messageId: schedule.messageId, scheduledId: schedule.id },
      });
      if (!updated) throw new NotFoundError();
      return updated;
    });
  }

  private async queue(actor: ActorContext, input: z.output<typeof sendDraftSchema> & { scheduledAt?: Date }) {
    const { organizationId } = await this.authz.requireInbox(actor, input.inboxId, "send", "drafts:manage");
    await this.authz.requireInbox(actor, input.inboxId, "send", "messages:send");
    const fingerprint = mailFingerprint({ mode: "draft", ...input });
    const prior = await findQueueReceipt(this.db, organizationId, input.inboxId, input.idempotencyKey, fingerprint);
    if (prior) return prior;
    const [draft] = await this.db.select().from(drafts).where(this.scope(input));
    if (!draft) throw new NotFoundError();
    if (draft.revision !== input.revision) throw new ConflictError("Draft changed");
    const parts = await this.db.select().from(attachments).where(eq(attachments.draftId, draft.id))
      .orderBy(attachments.createdAt, attachments.id);
    const addresses = (kind: "to" | "cc" | "bcc") => draft.recipients.filter((recipient) => recipient.kind === kind)
      .map(({ email, name }) => ({ address: email, ...(name ? { name } : {}) }));
    return this.messages.queueDraft(actor, {
      ...input, fingerprint, draft: { id: draft.id, revision: draft.revision }, threadId: draft.threadId,
      to: addresses("to"), cc: addresses("cc"), bcc: addresses("bcc"), subject: draft.subject,
      textBody: draft.textBody, htmlBody: draft.htmlBody, sourceAttachments: parts,
    });
  }

  private validateThread(tx: MailTransaction, inboxId: string, threadId: string | null | undefined) {
    if (!threadId) return;
    return tx.select({ id: threads.id }).from(threads).where(and(eq(threads.id, threadId), eq(threads.inboxId, inboxId)))
      .then(([existing]) => {
        if (!existing) throw new NotFoundError();
      });
  }

  private scope(input: DraftLocator) {
    return and(eq(drafts.inboxId, input.inboxId), eq(drafts.id, input.draftId));
  }
}
