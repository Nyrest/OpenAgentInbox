import {
  attachments, backgroundJobs, deliveryEvents, drafts, inboxAliases, inboxes, labels, messageLabels, messageRecipients, messageSearchDocuments,
  messages, outboundAttempts, threads, type Db,
} from "@openagentinbox/db";
import { countRemoteImages, sanitizeEmailHtml, type MailAddress } from "@openagentinbox/mail-engine";
import type { DeliveryEvent } from "@openagentinbox/providers";
import { ConflictError, NotFoundError, ValidationError, type ActorContext } from "@openagentinbox/shared";
import type { AttachmentStorage } from "@openagentinbox/storage";
import { and, desc, eq, exists, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import type { z } from "zod";
import { hasScope, type AuthzService } from "./authz";
import { inboxMessageListSchema } from "./inbox-filter-input";
import { inboxMessagePredicate, outboundRecipientPreview, withRecipientPreview } from "./inbox-message-scope";
import { visibleInboxPredicate } from "./inbox-service";
import type { SearchServiceOptions } from "./ai-search-provider";
import { processDecisionJob, forwardedHtml, forwardedText, ingestInbound, processAutomationJob, type InboundMail } from "./inbound-mail";
import {
  decodeMailCursor, forwardMessageSchema, mailAddressSchema, mailPage, messageLabelSchema, messageListSchema, messageLocatorSchema,
  messageStateSchema, parseMailInput, replyMessageSchema, sendMessageSchema, threadListSchema, threadLocatorSchema,
} from "./mail-input";
import { attachmentMetadata, inlineAttachmentPath, type MailContext, type StoredAttachment } from "./mail-storage";
import {
  deliveryIssue, mailFingerprint, processOutboundJob, queueOutbound, reconcileFailedOutboundJobs, recordDeliveryEvents,
  type OutboundProviderResolver, type OutgoingMail,
} from "./outbound-mail";

type MailJob = typeof backgroundJobs.$inferSelect;
type Locator = z.input<typeof messageLocatorSchema>;
type SendInput = z.input<typeof sendMessageSchema>;
type ReplyInput = z.input<typeof replyMessageSchema>;
type ForwardInput = z.input<typeof forwardMessageSchema>;
type SavedMessage = typeof messages.$inferSelect;

const summaryFields = {
  id: messages.id, inboxId: messages.inboxId, organizationId: messages.organizationId, threadId: messages.threadId,
  messageId: messages.messageId, fromAddress: messages.fromAddress, fromName: messages.fromName, subject: messages.subject,
  subaddress: messages.subaddress,
  direction: messages.direction, status: messages.status, readAt: messages.readAt, archivedAt: messages.archivedAt,
  trashedAt: messages.trashedAt, spamAt: messages.spamAt,
  starred: messages.starred, messageAt: messages.messageAt, createdAt: messages.createdAt, updatedAt: messages.updatedAt,
};
const detailFields = {
  ...summaryFields, headers: messages.headersJson, references: messages.references, inReplyTo: messages.inReplyTo,
  replyTo: messages.replyTo, textBody: messages.textBody, sanitizedHtml: messages.sanitizedHtml, rawIsOriginal: messages.rawIsOriginal,
};

function prefixedSubject(subject: string, prefix: "Re" | "Fwd") {
  return new RegExp(`^${prefix}:`, "i").test(subject) ? subject : `${prefix}: ${subject}`;
}

function referencesTo(source: SavedMessage): string[] {
  const id = source.deliveredMessageId ?? source.messageId;
  return [...new Set([...source.references, ...(id ? [id] : [])])];
}

function validAddress(value: MailAddress): MailAddress[] {
  const parsed = mailAddressSchema.safeParse(value);
  return parsed.success ? [parsed.data] : [];
}

export class MessageService {
  private readonly context: MailContext;

  constructor(private readonly db: Db, private readonly authz: AuthzService, storage: AttachmentStorage,
    private readonly aiOptions: SearchServiceOptions = {}) {
    this.context = { db, authz, storage };
  }

  async listMessages(actor: ActorContext, input: z.input<typeof messageListSchema> = {}, organizationId?: string) {
    const page = await this.listMessagePage(actor, parseMailInput(messageListSchema, input), organizationId);
    return { ...page, items: page.items.map(({ recipientPreview: _recipientPreview, ...row }) => row) };
  }

  async listInboxMessages(actor: ActorContext, input: z.input<typeof inboxMessageListSchema>) {
    const data = parseMailInput(inboxMessageListSchema, input);
    const page = await this.listMessagePage(actor, data, data.organizationId, data);
    return { ...page, items: page.items.map(withRecipientPreview) };
  }

  private async listMessagePage(
    actor: ActorContext, data: z.output<typeof messageListSchema>, organizationId?: string,
    browse?: z.output<typeof inboxMessageListSchema>,
  ) {
    this.authz.requireScope(actor, "messages:read");
    if (data.inboxId) {
      const inbox = await this.authz.requireInbox(actor, data.inboxId, "read", "messages:read");
      if (organizationId && inbox.organizationId !== organizationId) {
        throw new ValidationError("Inbox does not match organization");
      }
    }
    const cursor = decodeMailCursor(data.cursor);
    const rows = await this.db.select({ ...summaryFields, recipientPreview: browse ? outboundRecipientPreview : sql<null>`null` }).from(messages)
      .innerJoin(inboxes, and(eq(inboxes.id, messages.inboxId), eq(inboxes.organizationId, messages.organizationId)))
      .where(and(
        visibleInboxPredicate(actor, organizationId), data.inboxId ? eq(messages.inboxId, data.inboxId) : undefined,
        data.threadId ? eq(messages.threadId, data.threadId) : undefined,
        inboxMessagePredicate(this.db, data.folder ?? "all", browse?.criteria),
        data.folder ? undefined : data.archived === true ? isNotNull(messages.archivedAt) : isNull(messages.archivedAt),
        data.starred === undefined ? undefined : eq(messages.starred, data.starred),
        data.unread === undefined ? undefined : data.unread ? isNull(messages.readAt) : isNotNull(messages.readAt),
        data.labelId ? exists(this.db.select({ id: messageLabels.labelId }).from(messageLabels)
          .where(and(eq(messageLabels.messageId, messages.id), eq(messageLabels.labelId, data.labelId)))) : undefined,
        data.search ? exists(this.db.select({ id: messageSearchDocuments.messageId }).from(messageSearchDocuments).where(and(
          eq(messageSearchDocuments.messageId, messages.id),
          sql`${messageSearchDocuments.searchVector} @@ websearch_to_tsquery('simple', ${data.search})`,
        ))) : undefined,
        cursor ? or(lt(messages.messageAt, cursor[0]), and(eq(messages.messageAt, cursor[0]), lt(messages.id, cursor[1]))) : undefined,
      )).orderBy(desc(messages.messageAt), desc(messages.id)).limit(data.limit + 1);
    return mailPage(rows, data.limit, (row) => row.messageAt);
  }

  async listThreads(actor: ActorContext, input: z.input<typeof threadListSchema> = {}) {
    const data = parseMailInput(threadListSchema, input);
    this.authz.requireScope(actor, "messages:read");
    if (data.inboxId) await this.authz.requireInbox(actor, data.inboxId, "read", "messages:read");
    const cursor = decodeMailCursor(data.cursor);
    const rows = await this.db.select({ thread: threads }).from(threads)
      .innerJoin(inboxes, and(eq(inboxes.id, threads.inboxId), eq(inboxes.organizationId, threads.organizationId)))
      .where(and(visibleInboxPredicate(actor), data.inboxId ? eq(threads.inboxId, data.inboxId) : undefined,
        exists(this.db.select({ id: messages.id }).from(messages).where(and(
          eq(messages.threadId, threads.id), isNull(messages.trashedAt), isNull(messages.spamAt),
        ))),
        cursor ? or(lt(threads.lastMessageAt, cursor[0]), and(eq(threads.lastMessageAt, cursor[0]), lt(threads.id, cursor[1]))) : undefined,
      )).orderBy(desc(threads.lastMessageAt), desc(threads.id)).limit(data.limit + 1);
    return mailPage(rows.map(({ thread }) => thread), data.limit, (row) => row.lastMessageAt);
  }

  async getMessage(actor: ActorContext, input: Locator & { allowRemoteImages?: boolean }) {
    const { inboxId, messageId } = parseMailInput(messageLocatorSchema, {
      inboxId: input.inboxId, messageId: input.messageId,
    });
    await this.authz.requireInbox(actor, inboxId, "read", "messages:read");
    const [message] = await this.db.select({ ...detailFields, htmlBody: messages.htmlBody }).from(messages)
      .where(and(eq(messages.inboxId, inboxId), eq(messages.id, messageId)));
    if (!message) throw new NotFoundError();
    const [recipients, parts, assignedLabels, [attempt]] = await Promise.all([
      this.db.select().from(messageRecipients).where(eq(messageRecipients.messageId, message.id)).orderBy(messageRecipients.position),
      this.db.select({
        ...attachmentMetadata, extractedText: hasScope(actor, "attachments:read") ? attachments.extractedText : sql<null>`null`,
      }).from(attachments).where(eq(attachments.messageId, message.id)).orderBy(attachments.createdAt),
      this.db.select({ id: labels.id, name: labels.name, color: labels.color }).from(messageLabels)
        .innerJoin(labels, and(eq(labels.id, messageLabels.labelId), eq(labels.inboxId, inboxId)))
        .where(eq(messageLabels.messageId, message.id)).orderBy(labels.name, labels.id),
      message.direction === "outbound" && ["failed", "unknown", "queued", "sending"].includes(message.status)
        ? this.db.select({
            responseCode: outboundAttempts.responseCode, status: outboundAttempts.status, attemptNumber: outboundAttempts.attemptNumber,
            responseDetail: sql<string | null>`${deliveryEvents.payload}->>'responseDetail'`,
          }).from(outboundAttempts)
          .leftJoin(deliveryEvents, and(eq(deliveryEvents.outboundAttemptId, outboundAttempts.id),
            eq(deliveryEvents.providerEventType, "local.submission")))
          .where(and(
            eq(outboundAttempts.organizationId, message.organizationId), eq(outboundAttempts.inboxId, inboxId),
            eq(outboundAttempts.messageId, message.id),
          )).orderBy(desc(outboundAttempts.attemptNumber)).limit(1) : [],
    ]);
    const { htmlBody, ...publicMessage } = message;
    const issue = deliveryIssue(message.status, attempt);
    const remoteImageCount = htmlBody ? countRemoteImages(htmlBody) : 0;
    let sanitizedHtml = publicMessage.sanitizedHtml;
    const remoteImagesLoaded = Boolean(input.allowRemoteImages && htmlBody && remoteImageCount > 0);
    if (remoteImagesLoaded && htmlBody) {
      const inlineMap = new Map<string, string>();
      for (const part of parts) {
        if (part.contentId) {
          const path = inlineAttachmentPath(part.id, part.contentType);
          if (path) inlineMap.set(part.contentId, path);
        }
      }
      sanitizedHtml = sanitizeEmailHtml(htmlBody, (cid) => inlineMap.get(cid), { allowRemoteImages: true });
    }
    return {
      ...publicMessage,
      ...(issue ? { deliveryIssue: issue } : {}),
      ...(attempt?.responseCode && ((message.status === "failed" && (attempt.status === "failed" || attempt.status === "deferred"))
        || (message.status === "unknown" && attempt.status === "unknown"))
        ? {
          responseCode: attempt.responseCode,
          ...(actor.credential === "session" && attempt.responseDetail ? { responseDetail: attempt.responseDetail } : {}),
        } : {}),
      sanitizedHtml,
      remoteImageCount,
      remoteImagesLoaded,
      recipients,
      attachments: parts,
      labels: assignedLabels,
    };
  }

  async getRawMessage(actor: ActorContext, input: Locator) {
    const { inboxId, messageId } = parseMailInput(messageLocatorSchema, input);
    await this.authz.requireInbox(actor, inboxId, "read", "messages:read");
    const [message] = await this.db.select({ rawStorageKey: messages.rawStorageKey }).from(messages)
      .where(and(eq(messages.inboxId, inboxId), eq(messages.id, messageId)));
    if (!message) throw new NotFoundError();
    if (!message.rawStorageKey) {
      return { raw: "", truncated: false, sizeBytes: 0, available: false };
    }
    const maxBytes = 512 * 1024;
    let stream: ReadableStream<Uint8Array>;
    try {
      stream = await this.context.storage.download(message.rawStorageKey);
    } catch {
      return { raw: "", truncated: false, sizeBytes: 0, available: false };
    }
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let truncated = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (totalBytes + value.byteLength > maxBytes) {
          const remaining = maxBytes - totalBytes;
          if (remaining > 0) chunks.push(value.subarray(0, remaining));
          totalBytes += value.byteLength;
          truncated = true;
          await reader.cancel();
          break;
        }
        chunks.push(value);
        totalBytes += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(chunks.reduce((sum, c) => sum + c.byteLength, 0));
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return {
      raw: new TextDecoder("utf-8", { fatal: false }).decode(merged),
      truncated,
      sizeBytes: totalBytes,
      available: true,
    };
  }

  async getThread(actor: ActorContext, input: z.input<typeof threadLocatorSchema>) {
    const { inboxId, threadId } = parseMailInput(threadLocatorSchema, input);
    await this.authz.requireInbox(actor, inboxId, "read", "messages:read");
    const [thread] = await this.db.select().from(threads).where(and(eq(threads.inboxId, inboxId), eq(threads.id, threadId)));
    if (!thread) throw new NotFoundError();
    const rows = await this.db.select(summaryFields).from(messages).where(and(eq(messages.inboxId, inboxId), eq(messages.threadId, thread.id),
      isNull(messages.trashedAt), isNull(messages.spamAt)))
      .orderBy(desc(messages.messageAt), desc(messages.id)).limit(101);
    const page = mailPage(rows, 100, (row) => row.messageAt);
    return { thread, messages: page.items, nextCursor: page.nextCursor };
  }

  setMessageRead(actor: ActorContext, input: Locator & { read: boolean }) {
    return this.setMessageState(actor, input);
  }

  async setMessageState(actor: ActorContext, input: z.input<typeof messageStateSchema>) {
    const data = parseMailInput(messageStateSchema, input);
    if ([data.archived, data.trashed, data.spam].filter(Boolean).length > 1) throw new ValidationError("Select one folder");
    if ([data.read, data.archived, data.starred, data.trashed, data.spam].every(value => value === undefined)) {
      throw new ValidationError("Select a message state change");
    }
    return this.db.transaction(async (tx) => {
      await this.authz.requireInbox(actor, data.inboxId, "send", "messages:send", tx);
      const moving = data.archived || data.spam || data.trashed;
      function timestamp(column: typeof messages["readAt" | "archivedAt" | "spamAt" | "trashedAt"], set: boolean | undefined) {
        if (set === undefined) return undefined;
        return set ? sql`coalesce(${column}, now())` : null;
      }
      const [updated] = await tx.update(messages).set({
        readAt: timestamp(messages.readAt, data.read),
        trashedAt: timestamp(messages.trashedAt, data.trashed ?? (moving ? false : undefined)),
        spamAt: timestamp(messages.spamAt, data.spam ?? (moving ? false : undefined)),
        archivedAt: timestamp(messages.archivedAt, data.archived ?? (moving ? false : undefined)),
        starred: data.starred, updatedAt: new Date(),
      }).where(and(eq(messages.inboxId, data.inboxId), eq(messages.id, data.messageId))).returning(summaryFields);
      if (!updated) throw new NotFoundError();
      return updated;
    });
  }

  async setMessageLabel(actor: ActorContext, input: z.input<typeof messageLabelSchema>) {
    const { inboxId, messageId, labelId, assigned } = parseMailInput(messageLabelSchema, input);
    await this.db.transaction(async (tx) => {
      await this.authz.requireInbox(actor, inboxId, "send", "labels:manage", tx);
      const [message] = await tx.select({ id: messages.id }).from(messages)
        .where(and(eq(messages.inboxId, inboxId), eq(messages.id, messageId)));
      const [label] = await tx.select({ id: labels.id }).from(labels)
        .where(and(eq(labels.inboxId, inboxId), eq(labels.id, labelId)));
      if (!message || !label) throw new NotFoundError();
      if (assigned) await tx.insert(messageLabels).values({ inboxId, messageId, labelId }).onConflictDoNothing();
      else await tx.delete(messageLabels).where(and(
        eq(messageLabels.inboxId, inboxId), eq(messageLabels.messageId, messageId), eq(messageLabels.labelId, labelId),
      ));
    });
  }

  async send(actor: ActorContext, input: SendInput) {
    const data = parseMailInput(sendMessageSchema, input);
    const draft = await this.outgoingAttachments(actor, data);
    return queueOutbound(this.context, { ...data, ...draft, fingerprint: mailFingerprint({ mode: "send", ...data }) }, actor);
  }

  async reply(actor: ActorContext, input: ReplyInput) {
    const data = parseMailInput(replyMessageSchema, input);
    const source = await this.requireSource(actor, data);
    const draft = await this.outgoingAttachments(actor, data);
    const [original, own] = await Promise.all([
      this.db.select().from(messageRecipients).where(eq(messageRecipients.messageId, source.id)).orderBy(messageRecipients.position),
      this.ownAddresses(source.inboxId),
    ]);
    const originalTo = original.filter(({ kind }) => kind === "to")
      .flatMap(({ email, name }) => validAddress({ address: email, name: name ?? undefined }));
    const originalCc = original.filter(({ kind }) => kind === "cc")
      .flatMap(({ email, name }) => validAddress({ address: email, name: name ?? undefined }));
    const replyFrom = source.replyTo.length ? source.replyTo : [{ address: source.fromAddress, name: source.fromName ?? undefined }];
    const to = (source.direction === "outbound" ? originalTo : replyFrom.flatMap(validAddress))
      .filter(({ address }) => !own.has(address.toLowerCase()));
    const cc = data.replyAll ? [...(source.direction === "inbound" ? originalTo : []), ...originalCc]
      .filter(({ address }) => !own.has(address.toLowerCase())) : [];
    return queueOutbound(this.context, {
      ...data, ...draft, to, cc, subject: data.subject ?? prefixedSubject(source.subject, "Re"),
      mode: "reply", threadId: source.threadId, inReplyTo: source.deliveredMessageId ?? source.messageId, references: referencesTo(source),
      fingerprint: mailFingerprint({ mode: "reply", ...data }),
    }, actor);
  }

  async forward(actor: ActorContext, input: ForwardInput) {
    const data = parseMailInput(forwardMessageSchema, input);
    const source = await this.requireSource(actor, data);
    const draft = await this.outgoingAttachments(actor, data);
    const originalParts = await this.db.select().from(attachments).where(eq(attachments.messageId, source.id));
    return queueOutbound(this.context, {
      ...data, ...draft, sourceAttachments: [...originalParts, ...draft.sourceAttachments],
      subject: data.subject ?? prefixedSubject(source.subject, "Fwd"), textBody: forwardedText(source, data.textBody),
      htmlBody: forwardedHtml(source, data.htmlBody, data.textBody),
      mode: "forward", references: referencesTo(source), fingerprint: mailFingerprint({ mode: "forward", ...data }),
    }, actor);
  }

  async queueDraft(actor: ActorContext, mail: OutgoingMail) {
    return queueOutbound(this.context, mail, actor);
  }

  ingest(input: InboundMail) {
    return ingestInbound(this.context, input);
  }

  processSend(job: MailJob, resolveProvider: OutboundProviderResolver, signal?: AbortSignal) {
    return processOutboundJob(this.context, job, resolveProvider, signal);
  }

  processDecision(job: MailJob, signal?: AbortSignal) {
    return processDecisionJob(this.context, job, this.aiOptions, signal);
  }

  processAutomation(job: MailJob) {
    return processAutomationJob(this.context, job);
  }

  recordDeliveryEvents(organizationId: string, connectionId: string, events: DeliveryEvent[]) {
    return recordDeliveryEvents(this.context, organizationId, connectionId, events);
  }

  reconcileExhaustedSends() {
    return reconcileFailedOutboundJobs(this.context);
  }

  private async requireSource(actor: ActorContext, input: Locator) {
    await this.authz.requireInbox(actor, input.inboxId, "read", "messages:read");
    const [source] = await this.db.select().from(messages).where(and(eq(messages.inboxId, input.inboxId), eq(messages.id, input.messageId)));
    if (!source) throw new NotFoundError();
    return source;
  }

  private async ownAddresses(inboxId: string) {
    const [inbox] = await this.db.select({ email: inboxes.email }).from(inboxes).where(eq(inboxes.id, inboxId));
    if (!inbox) throw new NotFoundError();
    const aliases = await this.db.select({ email: inboxAliases.email }).from(inboxAliases)
      .where(and(eq(inboxAliases.inboxId, inboxId), eq(inboxAliases.active, true)));
    return new Set([inbox.email, ...aliases.map(({ email }) => email)].map((email) => email.toLowerCase()));
  }

  private async outgoingAttachments(actor: ActorContext, input: { inboxId: string; draftId?: string; attachmentIds?: string[] }): Promise<{
    draft?: OutgoingMail["draft"]; sourceAttachments: StoredAttachment[];
  }> {
    if (!input.draftId) {
      if (input.attachmentIds?.length) throw new ValidationError("Select a draft for outgoing attachments");
      return { sourceAttachments: [] };
    }
    await this.authz.requireInbox(actor, input.inboxId, "send", "drafts:manage");
    const [draft] = await this.db.select({ id: drafts.id, revision: drafts.revision }).from(drafts)
      .where(and(eq(drafts.id, input.draftId), eq(drafts.inboxId, input.inboxId)));
    if (!draft) throw new NotFoundError();
    const ids = [...new Set(input.attachmentIds)];
    if (input.attachmentIds && !ids.length) return { draft, sourceAttachments: [] };
    const sources = await this.db.select().from(attachments).where(and(
      eq(attachments.draftId, draft.id), ids.length ? inArray(attachments.id, ids) : undefined,
    )).orderBy(attachments.createdAt, attachments.id);
    if (ids.length && sources.length !== ids.length) throw new ConflictError("A draft attachment is unavailable");
    return { draft, sourceAttachments: sources };
  }
}
