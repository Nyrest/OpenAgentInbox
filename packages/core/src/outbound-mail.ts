import { createHash } from "node:crypto";
import {
  attachments, automations, backgroundJobs, deliveryEvents, domains, drafts, inboxAccessRules, inboxes, messageRecipients, messages, outboundAttempts, outboundSendReceipts,
  organization, outboxEvents, providerConnections, scheduledMessages, threads,
} from "@openagentinbox/db";
import { composeMime, limitMimeSource, MAX_OUTBOUND_RECIPIENTS, normalizeMessageId, normalizeSubject, sanitizeEmailHtml, type MailAddress } from "@openagentinbox/mail-engine";
import { ProviderError, type DeliveryEvent, type OutboundProvider, type OutboundSubmission } from "@openagentinbox/providers";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError, type ActorContext, type DeliveryStatus } from "@openagentinbox/shared";
import { and, eq, gt, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { ATTACHMENT_EXTRACT_JOB, stageUploads } from "./attachment-service";
import { isInboxAddressAllowed } from "./inbox-service";
import { inlineAttachmentPath, readStoredObject, storagePath, type MailContext, type MailTransaction, type StoredAttachment } from "./mail-storage";

export const MAIL_SEND_JOB = "mail.send";
export class AutomationBudgetError extends ConflictError {}
export class NoSendingProviderError extends ConflictError {
  constructor() { super("The inbox's domain has no sending provider"); }
}

type MailJob = typeof backgroundJobs.$inferSelect;
type Inbox = typeof inboxes.$inferSelect;
type ProviderConnection = typeof providerConnections.$inferSelect;
type Message = typeof messages.$inferSelect;
type OutboundAttempt = typeof outboundAttempts.$inferSelect;
export type DeliveryIssue = { state: "retrying" };

export function deliveryIssue(
  status: Message["status"], attempt?: Pick<OutboundAttempt, "status" | "attemptNumber">,
): DeliveryIssue | undefined {
  // A partially accepted submission stays queued only while deferred recipients are due for retry.
  if (status === "queued" && (attempt?.status === "deferred" || attempt?.status === "accepted")) return { state: "retrying" };
  if (status === "sending" && attempt?.status === "pending" && attempt.attemptNumber > 1) return { state: "retrying" };
}

export type OutboundProviderResolver = (connection: ProviderConnection) => OutboundProvider | Promise<OutboundProvider>;
export type OutgoingMail = {
  inboxId: string;
  idempotencyKey: string;
  fingerprint: string;
  to?: MailAddress[];
  cc?: MailAddress[];
  bcc?: MailAddress[];
  subject?: string;
  textBody?: string | null;
  htmlBody?: string | null;
  threadId?: string | null;
  inReplyTo?: string | null;
  references?: string[];
  automation?: { id: string; revision: number };
  mode?: "reply" | "forward" | "auto-reply" | "auto-forward";
  sourceAttachments?: StoredAttachment[];
  draft?: { id: string; revision?: number };
  scheduledAt?: Date;
};
type Recipient = { kind: "to" | "cc" | "bcc"; email: string; name?: string; position: number };

export function mailFingerprint(input: object): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("base64url");
}

type QueueReceipt = { messageId: string; jobId: string; scheduledId: string | null; duplicate: boolean };

function jobKey(inboxId: string, idempotencyKey: string) {
  return `${inboxId.length}:${inboxId}:${idempotencyKey}`;
}

function priorReceipt(jobId: string, receipt: { fingerprint?: unknown; messageId?: unknown; scheduledId?: unknown }, fingerprint: string): QueueReceipt {
  if (receipt.fingerprint !== fingerprint || typeof receipt.messageId !== "string") {
    throw new ConflictError("Idempotency key already belongs to a different message request");
  }
  return {
    messageId: receipt.messageId, jobId,
    scheduledId: typeof receipt.scheduledId === "string" ? receipt.scheduledId : null, duplicate: true,
  };
}

export async function findQueueReceipt(
  db: Pick<MailTransaction, "select">, organizationId: string, inboxId: string, idempotencyKey: string, fingerprint: string,
): Promise<QueueReceipt | null> {
  const key = jobKey(inboxId, idempotencyKey);
  const [job] = await db.select().from(backgroundJobs).where(and(
    eq(backgroundJobs.organizationId, organizationId), eq(backgroundJobs.jobType, MAIL_SEND_JOB),
    eq(backgroundJobs.idempotencyKey, key),
  ));
  if (job) return priorReceipt(job.id, job.payload, fingerprint);
  const [receipt] = await db.select().from(outboundSendReceipts).where(and(
    eq(outboundSendReceipts.organizationId, organizationId), eq(outboundSendReceipts.idempotencyKey, key),
  ));
  return receipt ? priorReceipt(receipt.jobId, receipt, fingerprint) : null;
}

function recipientRows(mail: OutgoingMail): Recipient[] {
  const seen = new Set<string>();
  const rows: Recipient[] = [];
  for (const kind of ["to", "cc", "bcc"] as const) {
    for (const address of mail[kind] ?? []) {
      const normalized = address.address.toLowerCase();
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      rows.push({ kind, email: address.address, name: address.name, position: rows.length });
    }
  }
  if (!rows.length || rows.length > MAX_OUTBOUND_RECIPIENTS) {
    throw new ValidationError(`An outbound message requires one to ${MAX_OUTBOUND_RECIPIENTS} recipients`);
  }
  return rows;
}

function addresses(rows: Recipient[], kind: Recipient["kind"]): MailAddress[] {
  return rows.filter((row) => row.kind === kind)
    .map((row) => row.name ? { address: row.email, name: row.name } : { address: row.email });
}

function isReply(mode: unknown) {
  return mode === "reply" || mode === "auto-reply";
}

async function requireAllowedRecipients(
  db: Pick<MailTransaction, "select">, inboxId: string, mode: unknown, recipients: readonly { email: string }[],
): Promise<void> {
  const rules = await db.select().from(inboxAccessRules).where(eq(inboxAccessRules.inboxId, inboxId));
  if (recipients.some(({ email }) => !isInboxAddressAllowed(rules, "send", email)
    || (isReply(mode) && !isInboxAddressAllowed(rules, "reply", email)))) {
    throw new ForbiddenError("Inbox access rules block one or more recipients");
  }
}

async function sendingRoute(
  db: Pick<MailTransaction, "select">, organizationId: string, inboxId: string,
) {
  const [route] = await db.select({ inbox: inboxes, provider: providerConnections }).from(inboxes).innerJoin(domains, and(
    eq(domains.organizationId, inboxes.organizationId), eq(domains.id, inboxes.domainId), eq(domains.status, "verified"),
  )).innerJoin(providerConnections, and(
    eq(providerConnections.organizationId, domains.organizationId), eq(providerConnections.id, domains.sendProviderId),
    eq(providerConnections.enabled, true), isNull(providerConnections.archivedAt),
  )).where(and(eq(inboxes.organizationId, organizationId), eq(inboxes.id, inboxId), eq(inboxes.active, true)));
  return route?.provider.capabilities.send === true ? route : null;
}

export async function queueOutbound(
  context: MailContext, mail: OutgoingMail, actor: ActorContext | undefined, expectedOrganizationId?: string,
): Promise<QueueReceipt> {
  const { db, authz, storage } = context;
  const organizationId = actor
    ? (await authz.requireInbox(actor, mail.inboxId, "send", "messages:send")).organizationId
    : expectedOrganizationId;
  if (!organizationId) throw new NotFoundError();
  const key = jobKey(mail.inboxId, mail.idempotencyKey);
  const previous = await findQueueReceipt(db, organizationId, mail.inboxId, mail.idempotencyKey, mail.fingerprint);
  if (previous) return previous;
  const initialRoute = await sendingRoute(db, organizationId, mail.inboxId);
  if (!initialRoute) throw new NoSendingProviderError();
  const { inbox, provider: initialProvider } = initialRoute;
  const recipients = recipientRows(mail);
  await requireAllowedRecipients(db, mail.inboxId, mail.mode, recipients);
  if (mail.scheduledAt && mail.scheduledAt.getTime() <= Date.now()) throw new ValidationError("Schedule must be in the future");
  const sources = mail.sourceAttachments ?? [];
  if (sources.length > 100 || sources.reduce((sum, source) => sum + source.size, 0) > 44 * 1024 * 1024) {
    throw new ValidationError("Outgoing attachments exceed the message size limit");
  }

  const id = crypto.randomUUID();
  const externalId = `<${id}@${inbox.email.split("@").at(-1)}>`;
  const rawStorageKey = storagePath(inbox.organizationId, inbox.id, `raw/${id}.eml`);
  const insertedAttachments = sources.map(source => {
    const attachmentId = crypto.randomUUID();
    return {
      id: attachmentId, messageId: id, storageKey: storagePath(organizationId, inbox.id, `attachment/${attachmentId}`),
      filename: source.filename, mimeType: source.mimeType, size: source.size,
      contentId: source.contentId, contentDisposition: source.contentDisposition,
      extractedText: source.extractedText, extractionStatus: source.extractionStatus,
    };
  });
  const staged = await stageUploads(db, organizationId, [rawStorageKey, ...insertedAttachments.map(part => part.storageKey)]);
  const inline = new Map<string, string>();
  const composeAttachments: NonNullable<Parameters<typeof composeMime>[0]["attachments"]> = [];
  const subject = mail.subject ?? "";
  const text = [mail.textBody, inbox.signature].filter(Boolean).join("\n\n") || null;
  const html = mail.htmlBody ?? null;
  const isAutomation = mail.mode === "auto-reply" || mail.mode === "auto-forward";
  const headers = isAutomation ? { "Auto-Submitted": mail.mode === "auto-reply" ? "auto-replied" : "auto-generated" } : undefined;
  try {
    for (const [index, source] of sources.entries()) {
      const { id: attachmentId, storageKey } = insertedAttachments[index]!;
      await storage.upload(storageKey, await storage.download(source.storageKey), { contentType: source.mimeType });
      const path = inlineAttachmentPath(attachmentId, source.mimeType);
      if (source.contentId && path) inline.set(source.contentId, path);
    }

    for (const attachment of insertedAttachments) {
      composeAttachments.push({
        filename: attachment.filename ?? "attachment", content: readStoredObject(storage, attachment.storageKey),
        contentType: attachment.mimeType, cid: attachment.contentId ?? undefined,
      });
    }
    const from = { address: inbox.email, name: inbox.displayName ?? undefined };
    const raw = await storage.upload(rawStorageKey, limitMimeSource(composeMime({
      from, to: addresses(recipients, "to"), cc: addresses(recipients, "cc"), bcc: addresses(recipients, "bcc"),
      subject, text, html, messageId: externalId, inReplyTo: mail.inReplyTo, references: mail.references,
      headers, attachments: composeAttachments,
    })), { contentType: "message/rfc822" });

    const result = await db.transaction(async (tx) => {
      const [workspace] = await tx.select({ id: organization.id }).from(organization)
        .where(eq(organization.id, organizationId)).for("share");
      if (!workspace) throw new NotFoundError();
      const [lockedInbox] = await tx.select({ id: inboxes.id }).from(inboxes)
        .where(and(eq(inboxes.organizationId, organizationId), eq(inboxes.id, inbox.id))).for("update");
      if (!lockedInbox) throw new NotFoundError();
      if (actor) await authz.requireInbox(actor, inbox.id, "send", "messages:send", tx);
      const existing = await findQueueReceipt(tx, inbox.organizationId, inbox.id, mail.idempotencyKey, mail.fingerprint);
      if (existing) return existing;
      const current = await sendingRoute(tx, inbox.organizationId, inbox.id);
      if (!current) throw new NoSendingProviderError();
      if (current.provider.id !== initialProvider.id || current.inbox.email !== inbox.email) {
        throw new ConflictError("The inbox's sending route changed");
      }
      await requireAllowedRecipients(tx, inbox.id, mail.mode, recipients);
      if (mail.automation) {
        const [rule] = await tx.select({ id: automations.id }).from(automations).where(and(
          eq(automations.organizationId, organizationId), eq(automations.id, mail.automation.id),
          eq(automations.revision, mail.automation.revision), eq(automations.enabled, true),
          sql`(${automations.inboxIds} is null or ${inbox.id} = any(${automations.inboxIds}))`,
        ));
        if (!rule) throw new ForbiddenError();
        // Serialized by the inbox row lock. Count persisted automated submissions, including completed jobs.
        const used = await tx.$count(messages, and(eq(messages.inboxId, inbox.id), eq(messages.direction, "outbound"),
          sql`${messages.createdAt} > now() - interval '1 hour'`,
          sql`${messages.headersJson} @> '[{"name":"Auto-Submitted"}]'::jsonb`));
        if (used >= 50) throw new AutomationBudgetError("rate limited");
      }
      if (mail.draft) {
        const [draft] = await tx.select({ revision: drafts.revision }).from(drafts)
          .where(and(eq(drafts.id, mail.draft.id), eq(drafts.inboxId, inbox.id))).for("update");
        if (!draft) throw new NotFoundError();
        if (mail.draft.revision !== undefined && draft.revision !== mail.draft.revision) throw new ConflictError("Draft changed");
      }

      await staged.commit(tx);
      const date = new Date();
      const threadId = await saveThread(tx, inbox, mail.threadId, subject, [inbox.email, ...recipients.map(({ email }) => email)], date);
      await tx.insert(messages).values({
        id, organizationId: inbox.organizationId, inboxId: inbox.id, threadId, rawStorageKey, rawSize: raw.sizeBytes, messageId: externalId,
        inReplyTo: mail.inReplyTo, references: mail.references ?? [], subject, textBody: text, htmlBody: html,
        sanitizedHtml: html ? sanitizeEmailHtml(html, (cid) => inline.get(cid)) : null, fromAddress: inbox.email,
        fromName: inbox.displayName, recipientSearchText: recipients.map(({ email, name }) => `${email} ${name ?? ""}`).join(" "),
        direction: "outbound", status: "queued", readAt: date, messageAt: date,
        headersJson: Object.entries(headers ?? {}).map(([name, value]) => ({ name, value })),
      });
      await tx.insert(messageRecipients).values(recipients.map((recipient) => ({ ...recipient, messageId: id })));
      if (insertedAttachments.length) await tx.insert(attachments).values(insertedAttachments);
      for (const attachment of insertedAttachments.filter(({ extractionStatus }) => extractionStatus === "pending")) {
        await tx.insert(backgroundJobs).values({
          organizationId: inbox.organizationId, jobType: ATTACHMENT_EXTRACT_JOB,
          payload: { attachmentId: attachment.id! }, idempotencyKey: attachment.id,
        });
      }
      const jobId = crypto.randomUUID();
      const scheduledId = mail.scheduledAt ? crypto.randomUUID() : null;
      await tx.insert(backgroundJobs).values({
        id: jobId, organizationId: inbox.organizationId, jobType: MAIL_SEND_JOB, idempotencyKey: key,
        payload: { messageId: id, scheduledId, fingerprint: mail.fingerprint, mode: mail.mode ?? "send" },
        runAt: mail.scheduledAt ?? date,
      });
      if (scheduledId && mail.scheduledAt) {
        await tx.insert(scheduledMessages).values({
          id: scheduledId, inboxId: inbox.id, draftId: mail.draft?.id, messageId: id, jobId,
          idempotencyKey: mail.idempotencyKey, scheduledAt: mail.scheduledAt,
        });
      }
      await tx.insert(outboxEvents).values({
        organizationId: inbox.organizationId, inboxId: inbox.id, eventType: scheduledId ? "draft.scheduled" : "message.queued",
        metadata: { messageId: id, threadId, ...(scheduledId ? { scheduledId } : {}), ...(mail.draft ? { draftId: mail.draft.id } : {}) },
      });
      return { messageId: id, jobId, scheduledId, duplicate: false };
    });
    if (result.duplicate) await staged.discard(storage);
    return result;
  } catch (error) {
    await staged.discard(storage);
    if (error instanceof RangeError) throw new ValidationError("Outgoing message exceeds the size limit");
    throw error;
  } finally {
    for (const part of composeAttachments) if ("destroy" in part.content) part.content.destroy();
  }
}

export async function saveThread(
  tx: MailTransaction, inbox: Pick<Inbox, "id" | "organizationId">, threadId: string | null | undefined,
  subject: string, participants: string[], date: Date,
): Promise<string> {
  if (threadId) {
    const scope = and(eq(threads.inboxId, inbox.id), eq(threads.id, threadId));
    const [existing] = await tx.select().from(threads).where(scope).for("update");
    if (!existing) throw new NotFoundError();
    await tx.update(threads).set({
      participants: [...new Set([...existing.participants, ...participants])],
      lastMessageAt: date > existing.lastMessageAt ? date : existing.lastMessageAt, updatedAt: new Date(),
    }).where(scope);
    return existing.id;
  }
  const id = crypto.randomUUID();
  await tx.insert(threads).values({
    id, organizationId: inbox.organizationId, inboxId: inbox.id, subject: normalizeSubject(subject),
    participants: [...new Set(participants)], lastMessageAt: date,
  });
  return id;
}

function submissionEvent(
  attempt: OutboundAttempt, recipientAddress: string, status: DeliveryStatus, occurredAt: Date,
): typeof deliveryEvents.$inferInsert {
  return {
    providerConnectionId: attempt.providerConnectionId, outboundAttemptId: attempt.id,
    providerEventId: `submission:${attempt.id}:${status}`, providerEventType: "local.submission",
    providerMessageId: attempt.providerMessageId, recipientAddress, status, occurredAt,
  };
}

async function lockProviderMessage(tx: MailTransaction, connectionId: string, providerMessageId: string) {
  const key = `delivery:${connectionId.length}:${connectionId}:${providerMessageId}`;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

type SubmissionOutcome = {
  status: "accepted" | "deferred" | "failed" | "unknown";
  retryConfigHash?: string;
  providerMessageId?: string;
  messageIdHeader?: string;
  responseCode?: string;
  responseDetail?: string;
  events: Array<{ email: string; status: DeliveryStatus; responseCode?: number }>;
  providerEvents?: DeliveryEvent[];
};

function normalizeSubmission(result: OutboundSubmission, recipients: string[]): SubmissionOutcome {
  const accepted = new Set(result.accepted?.map((email) => email.toLowerCase()));
  const rejected = new Set(result.rejected?.map((email) => email.toLowerCase()));
  const codes = new Map(result.recipientRejections?.map(({ recipient, responseCode }) => [recipient.toLowerCase(), responseCode]));
  const events = recipients.map((email): SubmissionOutcome["events"][number] => {
    const address = email.toLowerCase();
    const responseCode = codes.get(address);
    const status = accepted.has(address) ? "accepted" : responseCode && responseCode >= 400 && responseCode < 500 ? "deferred"
      : rejected.has(address) || (responseCode !== undefined && responseCode >= 500) ? "failed" : "unknown";
    return { email, status, responseCode };
  });
  const status = events.some((event) => event.status === "accepted") ? "accepted"
    : events.some((event) => event.status === "deferred") ? "deferred"
    : events.some((event) => event.status === "unknown") ? "unknown" : "failed";
  return { status, providerMessageId: result.messageId || undefined, messageIdHeader: result.messageIdHeader, events, providerEvents: result.events };
}

async function deferredRecipients(tx: MailTransaction, attemptId: string) {
  const rows = await tx.select({ email: deliveryEvents.recipientAddress }).from(deliveryEvents).where(and(
    eq(deliveryEvents.outboundAttemptId, attemptId), eq(deliveryEvents.providerEventType, "local.submission"),
    eq(deliveryEvents.status, "deferred"),
  ));
  return new Set(rows.flatMap(({ email }) => email ? [email.toLowerCase()] : []));
}

async function previouslyAccepted(tx: MailTransaction, messageId: string) {
  const [accepted] = await tx.select({ id: outboundAttempts.id }).from(outboundAttempts)
    .where(and(eq(outboundAttempts.messageId, messageId), eq(outboundAttempts.status, "accepted"))).limit(1);
  return !!accepted;
}

function transportAddress(email: string, name: string | null): string {
  return name ? `"${name.replace(/[\r\n]/g, " ").replace(/["\\]/g, "\\$&")}" <${email}>` : email;
}

async function completeSubmission(
  tx: MailTransaction, attempt: OutboundAttempt, message: Message, scheduledId: string | null, outcome: SubmissionOutcome, retry = false,
): Promise<void> {
  const now = new Date();
  const [active] = await tx.select({ id: messages.id }).from(messages).where(eq(messages.id, message.id)).for("update");
  if (!active) return;
  const alreadyAccepted = await previouslyAccepted(tx, message.id);
  if (outcome.providerMessageId) await lockProviderMessage(tx, attempt.providerConnectionId, outcome.providerMessageId);
  const [updated] = await tx.update(outboundAttempts).set({
    status: outcome.status, providerMessageId: outcome.providerMessageId,
    acceptedAt: outcome.status === "accepted" ? now : null,
    responseCode: outcome.responseCode, retryConfigHash: outcome.retryConfigHash ?? attempt.retryConfigHash, updatedAt: now,
  }).where(and(eq(outboundAttempts.id, attempt.id), inArray(outboundAttempts.status, ["pending", "unknown"]))).returning();
  if (!updated) return;
  if (outcome.events.length) {
    await tx.insert(deliveryEvents).values(outcome.events.map(({ email, status, responseCode }) => ({
      ...submissionEvent(updated, email, status, now),
      payload: {
        ...(responseCode !== undefined ? { responseCode } : {}),
        ...(outcome.responseDetail ? { responseDetail: outcome.responseDetail } : {}),
      },
    }))).onConflictDoNothing();
  }
  let deliveredMessageId = outcome.messageIdHeader;
  if (updated.providerMessageId) {
    const matches = await tx.select({ id: outboundAttempts.id }).from(outboundAttempts).where(and(
      eq(outboundAttempts.providerConnectionId, updated.providerConnectionId),
      eq(outboundAttempts.providerMessageId, updated.providerMessageId),
    )).limit(2);
    const linked = matches.length === 1 ? await tx.update(deliveryEvents).set({ outboundAttemptId: updated.id }).where(and(
      eq(deliveryEvents.providerConnectionId, updated.providerConnectionId),
      eq(deliveryEvents.providerMessageId, updated.providerMessageId), sql`${deliveryEvents.outboundAttemptId} is null`,
    )).returning({ id: deliveryEvents.id, status: deliveryEvents.status, payload: deliveryEvents.payload }) : [];
    // A signed acceptance event can arrive before the send response is committed.
    const earlyId = linked.find(({ payload }) => typeof payload.rfcMessageId === "string")?.payload.rfcMessageId;
    if (typeof earlyId === "string") deliveredMessageId ??= earlyId;
    if (linked.length) await tx.insert(outboxEvents).values(linked.map((event) => ({
      organizationId: message.organizationId, inboxId: message.inboxId,
      eventType: ["delivered", "bounced", "complained"].includes(event.status) ? `message.${event.status}` : `delivery.${event.status}`,
      metadata: { messageId: message.id, deliveryEventIds: [event.id] },
    })));
  }
  const messageStatus = retry ? "queued" : alreadyAccepted || outcome.status === "accepted" ? "sent"
    : outcome.status === "unknown" ? "unknown" : "failed";
  await tx.update(messages).set({
    status: messageStatus, deliveredMessageId, updatedAt: now,
  }).where(eq(messages.id, message.id));
  if (scheduledId) {
    await tx.update(scheduledMessages).set({ status: messageStatus, updatedAt: now })
      .where(and(eq(scheduledMessages.id, scheduledId), eq(scheduledMessages.messageId, message.id)));
  }
  if (outcome.status !== "accepted" || !alreadyAccepted) {
    await tx.insert(outboxEvents).values({
      organizationId: message.organizationId, inboxId: message.inboxId,
      eventType: outcome.status === "accepted" ? "message.sent" : `submission.${outcome.status}`,
      metadata: { messageId: message.id, attemptId: attempt.id, status: outcome.status },
    });
  }
  for (const event of outcome.providerEvents ?? []) {
    await insertDeliveryEvent(tx, message.organizationId, updated.providerConnectionId, event, updated);
  }
}

async function submissionHistory(tx: MailTransaction, messageId: string) {
  const rows = await tx.select({ attempt: outboundAttempts, driver: providerConnections.driver }).from(outboundAttempts)
    .innerJoin(providerConnections, eq(providerConnections.id, outboundAttempts.providerConnectionId))
    .where(eq(outboundAttempts.messageId, messageId)).orderBy(outboundAttempts.attemptNumber);
  // Old workers can record a timeout without a hash even after migration. A later
  // connection failure does not resolve an earlier ambiguous submission.
  const ambiguous = rows.filter(({ attempt, driver }) => {
    if (attempt.status !== "deferred") return false;
    if (attempt.retryConfigHash) return true;
    const code = attempt.responseCode;
    return driver === "resend" && (code === null || ["no_response", "timeout", "connection_reset", "409"].includes(code)
      || /^[25]\d\d$/.test(code));
  });
  return { previous: rows.at(-1)?.attempt, preceding: rows.at(-2)?.attempt, ambiguous };
}

async function failUnsubmitted(
  tx: MailTransaction, message: Message, scheduledId: string | null, priorAttempt: OutboundAttempt | undefined, ambiguous: boolean,
) {
  const updatedAt = new Date();
  const accepted = await previouslyAccepted(tx, message.id);
  const status = ambiguous ? "unknown" : "failed";
  if (priorAttempt) {
    const deferred = await deferredRecipients(tx, priorAttempt.id);
    if (status === "unknown") await tx.update(outboundAttempts).set({ status, updatedAt }).where(eq(outboundAttempts.id, priorAttempt.id));
    if (deferred.size) await tx.insert(deliveryEvents).values(Array.from(deferred, (email) => ({
      ...submissionEvent(priorAttempt, email, status, updatedAt), providerEventType: "local.retry-abandoned",
    }))).onConflictDoNothing();
  }
  await tx.update(messages).set({ status: accepted ? "sent" : status, updatedAt }).where(eq(messages.id, message.id));
  if (scheduledId) await tx.update(scheduledMessages).set({ status: accepted ? "sent" : status, updatedAt })
    .where(and(eq(scheduledMessages.id, scheduledId), eq(scheduledMessages.messageId, message.id)));
  await tx.insert(outboxEvents).values({
    organizationId: message.organizationId, inboxId: message.inboxId, eventType: `submission.${status}`,
    metadata: { messageId: message.id, status },
  });
}

export async function processOutboundJob(
  context: MailContext, job: MailJob, resolveProvider: OutboundProviderResolver, signal?: AbortSignal,
): Promise<{ retryAt?: Date }> {
  const { db, storage } = context;
  const { messageId, mode } = job.payload;
  const scheduledId = typeof job.payload.scheduledId === "string" ? job.payload.scheduledId : null;
  if (job.jobType !== MAIL_SEND_JOB || !job.organizationId || !job.lockToken
    || typeof messageId !== "string") return {};

  const submission = await db.transaction(async (tx) => {
    const [leased] = await tx.select({ id: backgroundJobs.id }).from(backgroundJobs).where(and(
      eq(backgroundJobs.id, job.id), eq(backgroundJobs.lockToken, job.lockToken!), eq(backgroundJobs.status, "running"),
      gt(backgroundJobs.leaseExpiresAt, sql`now()`),
    )).for("update");
    if (!leased) return null;
    const [message] = await tx.select().from(messages).where(and(eq(messages.id, messageId),
      eq(messages.organizationId, job.organizationId!), eq(messages.direction, "outbound"))).for("update");
    if (!message || (message.status !== "queued" && message.status !== "sending")) return null;
    const allRecipients = await tx.select().from(messageRecipients).where(eq(messageRecipients.messageId, message.id))
      .orderBy(messageRecipients.position);
    const { previous, preceding: beforePending, ambiguous } = await submissionHistory(tx, message.id);
    const preceding = previous?.status === "pending" ? beforePending : previous;
    const attempted = previous?.status === "pending" ? previous.recipientAddresses : null;
    const scope = attempted ? new Set(attempted) : preceding ? await deferredRecipients(tx, preceding.id) : null;
    const rows = scope ? allRecipients.filter(({ email }) => scope.has(email.toLowerCase())) : allRecipients;
    if (previous?.status === "pending") {
      await completeSubmission(tx, previous, message, scheduledId, {
        status: "unknown", events: rows.map(({ email }) => ({ email, status: "unknown" })),
      });
      return null;
    }
    const route = await sendingRoute(tx, message.organizationId, message.inboxId);
    // Resend keeps idempotency keys for 24 hours. Reserve one hour for clock skew and submission.
    const retryUntil = ambiguous.length ? ambiguous[0]!.attempt.createdAt.getTime() + 23 * 60 * 60 * 1000 : Infinity;
    try {
      if (!route || !rows.length || Date.now() >= retryUntil) throw new ForbiddenError();
      if (ambiguous.some(({ attempt }) => attempt.providerConnectionId !== route.provider.id ||
        (attempt.retryConfigHash ? attempt.retryConfigHash !== configHash(route.provider)
          : route.provider.updatedAt > attempt.createdAt))) throw new ForbiddenError();
      await requireAllowedRecipients(tx, message.inboxId, mode, rows);
    } catch (error) {
      if (!(error instanceof ForbiddenError)) throw error;
      await failUnsubmitted(tx, message, scheduledId, previous, ambiguous.length > 0);
      return null;
    }
    const [attempt] = await tx.insert(outboundAttempts).values({
      organizationId: message.organizationId, inboxId: message.inboxId, messageId, providerConnectionId: route.provider.id,
      attemptNumber: (previous?.attemptNumber ?? 0) + 1, idempotencyKey: job.idempotencyKey ?? job.id,
      retryConfigHash: ambiguous.length ? configHash(route.provider) : null,
      recipientAddresses: rows.map(({ email }) => email.toLowerCase()),
    }).returning();
    if (!attempt) throw new Error("Outbound attempt could not be recorded");
    await tx.update(messages).set({ status: "sending", updatedAt: new Date() }).where(eq(messages.id, message.id));
    if (scheduledId) await tx.update(scheduledMessages).set({ status: "queued", updatedAt: new Date() })
      .where(and(eq(scheduledMessages.id, scheduledId), eq(scheduledMessages.messageId, message.id)));
    return { provider: route.provider, message, attempt, rows, retryUntil };
  });
  if (!submission) return {};

  const { provider, message, attempt, rows } = submission;
  let outcome: SubmissionOutcome;
  let providerCalled = false;
  const opened = new Set<ReturnType<typeof readStoredObject>>();
  const open = (key: string) => {
    const stream = readStoredObject(storage, key);
    opened.add(stream);
    stream.once("close", () => opened.delete(stream));
    return stream;
  };
  let legacySize: Promise<number> | undefined;
  const lookupSize = async () => {
    const metadata = await storage.headObject(message.rawStorageKey).catch((error) => {
      if (error instanceof NotFoundError) throw error;
      throw new ProviderError("Could not read stored message size", "temporary", "storage_unavailable");
    });
    if (!metadata) throw new NotFoundError("Object unavailable");
    return metadata.sizeBytes;
  };
  try {
    const adapter = await resolveProvider(provider);
    const recipientsOf = (kind: Recipient["kind"]) => rows.filter((row) => row.kind === kind)
      .map(({ email, name }) => transportAddress(email, name));
    const parts = await db.select().from(attachments).where(eq(attachments.messageId, message.id));
    signal?.throwIfAborted();
    const [owned] = await db.select({ id: backgroundJobs.id, config: providerConnections.encryptedConfig }).from(backgroundJobs)
      .innerJoin(providerConnections, and(eq(providerConnections.id, provider.id),
        eq(providerConnections.organizationId, backgroundJobs.organizationId))).where(and(
        eq(backgroundJobs.id, job.id), eq(backgroundJobs.lockToken, job.lockToken),
        eq(backgroundJobs.status, "running"), gt(backgroundJobs.leaseExpiresAt, sql`now()`),
      ));
    if (!owned) return {};
    if (Date.now() >= submission.retryUntil) throw new ProviderError("Idempotency window expired", "unknown");
    if (owned.config.encrypted !== provider.encryptedConfig.encrypted) throw new ProviderError("Provider configuration changed", "temporary");
    providerCalled = true;
    const headers = Object.fromEntries(message.headersJson.map(({ name, value }) => [name, value]));
    if (message.inReplyTo) headers["In-Reply-To"] = message.inReplyTo;
    if (message.references.length) headers["References"] = message.references.join(" ");
    const response = await adapter.send({
      from: transportAddress(message.fromAddress, message.fromName), mailFrom: message.fromAddress,
      to: recipientsOf("to"), cc: recipientsOf("cc"), bcc: recipientsOf("bcc"),
      idempotencyKey: mailFingerprint({ organizationId: message.organizationId, key: job.idempotencyKey ?? job.id }),
      raw: {
        get size() { return message.rawSize ?? (legacySize ??= lookupSize()); },
        open: () => open(message.rawStorageKey),
      },
      signal, subject: message.subject, text: message.textBody ?? undefined,
      html: message.htmlBody ?? undefined, headers,
      attachments: parts.map(part => ({
        filename: part.filename ?? "attachment", content: { size: part.size, open: () => open(part.storageKey) },
        contentType: part.mimeType, cid: part.contentId ?? undefined,
      })),
    });
    outcome = normalizeSubmission(response, rows.map(({ email }) => email));
  } catch (error) {
    const verdict = error instanceof ProviderError ? error.outcome
      : error instanceof NotFoundError ? "permanent" : providerCalled ? "unknown" : "temporary";
    const status = verdict === "temporary" ? "deferred" : verdict === "permanent" && !attempt.retryConfigHash ? "failed" : "unknown";
    const responseCode = error instanceof ProviderError ? error.responseCode : undefined;
    outcome = { status, events: rows.map(({ email }) => ({ email, status })),
      retryConfigHash: providerCalled && error instanceof ProviderError && error.requiresIdempotency ? configHash(provider) : undefined,
      responseCode: !providerCalled && status === "deferred" ? "preflight" : responseCode,
      responseDetail: error instanceof ProviderError ? error.responseDetail : undefined };
  } finally {
    for (const source of opened) source.destroy();
  }
  const retry = await db.transaction(async (tx) => {
    // Preserve late provider evidence while allowing only the current lease to requeue recipients.
    const [owned] = await tx.select({ id: backgroundJobs.id }).from(backgroundJobs).where(and(
      eq(backgroundJobs.id, job.id), eq(backgroundJobs.lockToken, job.lockToken!),
      eq(backgroundJobs.status, "running"), gt(backgroundJobs.leaseExpiresAt, sql`now()`),
    )).for("update");
    const retry = !!owned && job.attempts < job.maxAttempts && outcome.events.some(({ status }) => status === "deferred");
    if (!retry) {
      const unresolved = outcome.retryConfigHash || attempt.retryConfigHash;
      outcome.events = outcome.events.map((event) => event.status === "deferred" ? { ...event, status: unresolved ? "unknown" : "failed" } : event);
      if (outcome.status === "deferred") outcome.status = outcome.events.some(({ status }) => status === "unknown") ? "unknown" : "failed";
    }
    await completeSubmission(tx, attempt, message, scheduledId, outcome, retry);
    return retry;
  });
  return retry ? { retryAt: new Date(Date.now() + 30_000 * 2 ** Math.min(job.attempts - 1, 8)) } : {};
}

function configHash(provider: ProviderConnection) {
  return createHash("sha256").update(provider.encryptedConfig.encrypted).digest("hex");
}

export async function reconcileFailedOutboundJobs(context: MailContext): Promise<void> {
  const { db } = context;
  const failed = await db.select({ job: backgroundJobs, message: messages }).from(backgroundJobs).innerJoin(messages, and(
    eq(messages.organizationId, backgroundJobs.organizationId), eq(messages.id, sql`${backgroundJobs.payload}->>'messageId'`),
    inArray(messages.status, ["sending", "queued"]), eq(messages.direction, "outbound"),
  )).where(and(eq(backgroundJobs.jobType, MAIL_SEND_JOB), eq(backgroundJobs.status, "failed"))).limit(50);
  for (const { job, message } of failed) {
    await db.transaction(async (tx) => {
      const [locked] = await tx.select().from(messages).where(and(eq(messages.id, message.id),
        inArray(messages.status, ["sending", "queued"]))).for("update");
      if (!locked) return;
      const { previous: attempt, preceding, ambiguous } = await submissionHistory(tx, message.id);
      const scheduledId = typeof job.payload.scheduledId === "string" ? job.payload.scheduledId : null;
      if (attempt?.status !== "pending") {
        await failUnsubmitted(tx, locked, scheduledId, attempt, ambiguous.length > 0);
        return;
      }
      const scope = attempt.recipientAddresses ? new Set(attempt.recipientAddresses)
        : preceding ? await deferredRecipients(tx, preceding.id) : null;
      const allRecipients = await tx.select({ email: messageRecipients.email }).from(messageRecipients)
        .where(eq(messageRecipients.messageId, message.id));
      const rows = scope ? allRecipients.filter(({ email }) => scope.has(email.toLowerCase())) : allRecipients;
      await completeSubmission(tx, attempt, locked, scheduledId, {
        status: "unknown", events: rows.map(({ email }) => ({ email, status: "unknown" })),
      });
    });
  }
}

export async function recordDeliveryEvents(
  context: MailContext, organizationId: string, connectionId: string, events: DeliveryEvent[],
): Promise<void> {
  if (!events.length) return;
  for (const event of events) {
    await context.db.transaction(async (tx) => {
      const [connection] = await tx.select({ organizationId: providerConnections.organizationId }).from(providerConnections)
        .innerJoin(organization, eq(organization.id, providerConnections.organizationId))
        .where(and(eq(providerConnections.organizationId, organizationId), eq(providerConnections.id, connectionId)))
        .for("share", { of: organization });
      if (!connection) throw new NotFoundError();
      await lockProviderMessage(tx, connectionId, event.messageId);
      const matches = await tx.select({ id: outboundAttempts.id, inboxId: outboundAttempts.inboxId, messageId: outboundAttempts.messageId })
        .from(outboundAttempts).where(and(
          eq(outboundAttempts.organizationId, organizationId), eq(outboundAttempts.providerConnectionId, connectionId),
          eq(outboundAttempts.providerMessageId, event.messageId),
          isNotNull(outboundAttempts.providerMessageId),
        )).limit(2);
      const attempt = matches.length === 1 ? matches[0] : undefined;
      await insertDeliveryEvent(tx, organizationId, connectionId, event, attempt);
    });
  }
}

async function insertDeliveryEvent(
  tx: MailTransaction, organizationId: string, connectionId: string, event: DeliveryEvent,
  attempt?: Pick<OutboundAttempt, "id" | "messageId" | "inboxId">,
) {
  const rfcMessageId = event.status === "accepted" && event.rfcMessageId && Buffer.byteLength(event.rfcMessageId) <= 998
    ? normalizeMessageId(event.rfcMessageId) : null;
  const addresses = event.recipients.length ? [...new Set(event.recipients.map((email) => email.toLowerCase()))] : [null];
  const inserted = await tx.insert(deliveryEvents).values(addresses.map((recipientAddress) => ({
    providerConnectionId: connectionId, outboundAttemptId: attempt?.id, providerMessageId: event.messageId,
    providerEventId: event.id, providerEventType: event.type, recipientAddress, status: event.status, occurredAt: event.occurredAt,
    payload: { ...(rfcMessageId ? { rfcMessageId } : {}), ...(event.reason ? { reason: event.reason } : {}) },
  }))).onConflictDoNothing().returning({ id: deliveryEvents.id });
  if (inserted.length && attempt && rfcMessageId) {
    await tx.update(messages).set({ deliveredMessageId: rfcMessageId, updatedAt: new Date() }).where(and(
      eq(messages.organizationId, organizationId), eq(messages.inboxId, attempt.inboxId), eq(messages.id, attempt.messageId),
      eq(messages.direction, "outbound"), isNull(messages.deliveredMessageId),
    ));
  }
  if (inserted.length && attempt) await tx.insert(outboxEvents).values({
    organizationId, inboxId: attempt.inboxId,
    eventType: ["delivered", "bounced", "complained"].includes(event.status) ? `message.${event.status}` : `delivery.${event.status}`,
    metadata: { messageId: attempt.messageId, deliveryEventIds: inserted.map(({ id }) => id) },
  });
}
