import {
  attachments, automationRuns, automations, backgroundJobs, domains, failBackgroundJob, inboxAccessRules, inboxAliases, inboxes, inboundDedup,
  messageRecipients, messages, organization, outboxEvents, providerConnections, threads,
} from "@openagentinbox/db";
import { envelopeFingerprint, limitMimeSource, mimeContentIdentity, normalizeSubject, parseMime, sanitizeEmailHtml, type MimeSource, type ParsedMessage } from "@openagentinbox/mail-engine";
import type { InboundMessage } from "@openagentinbox/providers";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@openagentinbox/shared";
import { and, desc, eq, exists, inArray, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { ATTACHMENT_EXTRACT_JOB, stageUploads, STORAGE_DELETE_JOB } from "./attachment-service";
import { domainOf, inboundTargets, subaddressOf } from "./inbound-routing";
import { isInboxAddressAllowed } from "./inbox-service";
import { mailAddressSchema } from "./mail-input";
import { discardUnreferenced, inlineAttachmentPath, MAIL_DECIDE_JOB, readStoredObject, storagePath, type MailContext, type MailTransaction } from "./mail-storage";
import { AutomationBudgetError, mailFingerprint, NoSendingProviderError, queueOutbound, saveThread } from "./outbound-mail";

import { AIProviderSettings, type SearchServiceOptions } from "./ai-search-provider";
import { decisionConditions } from "./automation-input";
import { buildMessageFacts, decisionInput, storedMessageFacts, type Decisions } from "./automation-engine";
import { applyAutomation, automationPlan, enabledAutomations, parseStoredAutomation, MAIL_AUTOMATION_JOB } from "./automation-execution";

export { MAIL_AUTOMATION_JOB, MAIL_DECIDE_JOB };

export class InboundRouteChangedError extends NotFoundError {}

export type InboundMail = {
  organizationId: string;
  inboxId: string;
  route?: { domainId: string; recipient: string };
  providerConnectionId: string;
  providerMessageKey: string;
  legacyProviderMessageKey?: string;
  previousDelivery?: InboundMessage["previousDelivery"];
  raw: MimeSource;
  envelopeSender?: string;
  originalRaw?: boolean;
  decisions?: Decisions;
};

type MailJob = typeof backgroundJobs.$inferSelect;
async function getInboundInbox(
  db: Pick<MailTransaction, "select">, mail: InboundMail, lock = false,
) {
  const inboxDomain = alias(domains, "inbox_domain");
  const query = db.select({
    inbox: inboxes, domain: { id: domains.id, name: domains.name, subaddressing: domains.subaddressing },
  }).from(inboxes).innerJoin(inboxDomain, and(
    eq(inboxDomain.organizationId, inboxes.organizationId), eq(inboxDomain.id, inboxes.domainId), eq(inboxDomain.status, "verified"),
  )).innerJoin(domains, and(
    eq(domains.organizationId, inboxes.organizationId), eq(domains.status, "verified"),
    mail.route ? eq(domains.id, mail.route.domainId) : eq(domains.id, inboxes.domainId),
    mail.route ? eq(sql`lower(${domains.name})`, domainOf(mail.route.recipient)) : undefined,
  )).innerJoin(providerConnections, and(
    eq(providerConnections.organizationId, domains.organizationId), eq(providerConnections.id, domains.receiveProviderId),
  )).where(and(
    eq(inboxes.organizationId, mail.organizationId), eq(inboxes.id, mail.inboxId), eq(inboxes.active, true),
    eq(providerConnections.id, mail.providerConnectionId), eq(providerConnections.enabled, true), isNull(providerConnections.archivedAt),
  ));
  const [result] = lock ? await query.for("update", { of: [inboxes, inboxDomain, domains] }) : await query;
  if (!result) throw new InboundRouteChangedError();
  if (mail.route) {
    const [target] = await inboundTargets(db, mail.organizationId, [result.domain], [mail.route.recipient]);
    if (target?.inboxId !== mail.inboxId) throw new InboundRouteChangedError();
  }
  return result.inbox;
}

const replySubject = /^(?:re|aw|sv)(?:\[\d+\])?\s*:/iu;
const dayMs = 24 * 60 * 60 * 1_000;

async function findThread(tx: MailTransaction, inboxId: string, parsed: ParsedMessage, date: Date): Promise<string | undefined> {
  const linkedIds = [...new Set([parsed.inReplyTo, ...parsed.references.slice().reverse()].filter((id): id is string => !!id))];
  if (linkedIds.length) {
    // Digests bound index keys. Always compare the original identifiers too.
    const ids = sql`${sql.param(linkedIds, messages.references)}::text[]`;
    const matches = (column: typeof messages.messageId | typeof messages.deliveredMessageId) =>
      sql`md5(${column}) = any(message_id_digests(${ids})) and ${column} = any(${ids})`;
    const found = await tx.select({ externalId: messages.messageId, deliveredId: messages.deliveredMessageId, threadId: messages.threadId }).from(messages)
      .where(and(eq(messages.inboxId, inboxId), or(matches(messages.messageId), matches(messages.deliveredMessageId))))
      .orderBy(desc(messages.createdAt), desc(messages.id));
    for (const id of linkedIds) {
      const parent = found.find(({ externalId, deliveredId }) => externalId === id || deliveredId === id);
      if (parent) return parent.threadId;
    }
  }
  if (parsed.messageId) {
    const [child] = await tx.select({ threadId: messages.threadId }).from(messages).where(and(eq(messages.inboxId, inboxId),
      or(
        sql`md5(${messages.inReplyTo}) = md5(${parsed.messageId}) and ${messages.inReplyTo} = ${parsed.messageId}`,
        sql`message_id_digests(${messages.references}) @> array[md5(${parsed.messageId})] and ${messages.references} @> array[${parsed.messageId}]::text[]`,
      )))
      .orderBy(messages.createdAt, messages.id).limit(1);
    if (child) return child.threadId;
  }
  const subject = normalizeSubject(parsed.subject);
  const sender = parsed.from[0]?.address.toLowerCase();
  if (!sender || !subject || (!parsed.inReplyTo && !replySubject.test(parsed.subject.trim()))) return undefined;
  const earliest = new Date(date.getTime() - 30 * dayMs).toISOString();
  const latest = new Date(date.getTime() + dayMs).toISOString();
  const matches = await tx.select({ id: threads.id }).from(threads).where(and(
    eq(threads.inboxId, inboxId), eq(threads.subject, subject),
    sql`${threads.lastMessageAt} between ${earliest}::timestamptz and ${latest}::timestamptz`,
    sql`exists (select 1 from jsonb_array_elements_text(${threads.participants}) participant(address)
      where lower(participant.address) = ${sender})`,
  )).limit(2);
  return matches.length === 1 ? matches[0]?.id : undefined;
}

async function cleanupStage({ db, storage }: MailContext, organizationId: string, key: string) {
  try { await storage.delete(key); }
  catch {
    await db.insert(backgroundJobs).values({
      jobType: STORAGE_DELETE_JOB, idempotencyKey: key, payload: { key, organizationId }, maxAttempts: 24,
    }).onConflictDoNothing();
  }
}

function decisionOwner({ organizationId, inboxId }: InboundMail, scopedKey: string) {
  const idempotencyKey = `decide:${inboxId}:${scopedKey}`;
  const scope = and(eq(backgroundJobs.organizationId, organizationId), eq(backgroundJobs.jobType, MAIL_DECIDE_JOB),
    eq(backgroundJobs.idempotencyKey, idempotencyKey));
  return { idempotencyKey, scope };
}

async function retireDecision(tx: MailTransaction, mail: InboundMail, scopedKey: string) {
  const { organizationId, inboxId } = mail;
  const [retired] = await tx.delete(backgroundJobs).where(and(decisionOwner(mail, scopedKey).scope,
    inArray(backgroundJobs.status, ["failed", "pending", "running"]),
  )).returning({ payload: backgroundJobs.payload });
  const key = retired?.payload.stageKey;
  if (typeof key === "string" && key.startsWith(storagePath(organizationId, inboxId, "automation-staging/"))) {
    await tx.insert(backgroundJobs).values({
      jobType: STORAGE_DELETE_JOB, idempotencyKey: key, payload: { key, organizationId }, maxAttempts: 24,
    }).onConflictDoNothing();
  }
}

async function deferInbound(context: MailContext, mail: InboundMail, scopedKey: string) {
  const { raw, decisions: _, ...input } = mail;
  const { organizationId, inboxId } = input;
  const stageKey = storagePath(organizationId, inboxId, `automation-staging/${crypto.randomUUID()}.eml`);
  const staged = await stageUploads(context.db, organizationId, [stageKey]);
  await context.storage.upload(stageKey, limitMimeSource(raw), { contentType: "message/rfc822" });
  const { idempotencyKey, scope: ownerScope } = decisionOwner(mail, scopedKey);
  try {
    const queued = await context.db.transaction(async tx => {
      // Serialize with routing changes, workspace deletion and final ingestion after the upload.
      await tx.select({ id: organization.id }).from(organization).where(eq(organization.id, organizationId)).for("share");
      await getInboundInbox(tx, mail, true);
      const [duplicate] = await tx.select({ id: inboundDedup.messageId }).from(inboundDedup).where(and(
        eq(inboundDedup.inboxId, inboxId), eq(inboundDedup.providerMessageKey, scopedKey)));
      if (duplicate) return false;

      // Keep the current lease. Failure and lease recovery both use the persisted retry
      // budget, so a replay on the last attempt gets a retry only if this worker fails.
      const [owner] = await tx.select().from(backgroundJobs).where(ownerScope).for("update");
      if (owner && owner.status !== "failed") {
        if (owner.status === "running" && owner.attempts === owner.maxAttempts) {
          await tx.update(backgroundJobs).set({ attempts: 0, updatedAt: new Date() }).where(eq(backgroundJobs.id, owner.id));
        }
        return false;
      }
      if (owner) await retireDecision(tx, mail, scopedKey);
      const [created] = await tx.insert(backgroundJobs).values({
        organizationId, jobType: MAIL_DECIDE_JOB, idempotencyKey, payload: { input, stageKey },
      }).onConflictDoNothing().returning({ id: backgroundJobs.id });
      if (created) await staged.commit(tx);
      return !!created;
    });
    if (queued) return { status: "deferred" as const, messageId: null };
  } catch (error) {
    await staged.discard(context.storage);
    throw error;
  }
  await cleanupStage(context, organizationId, stageKey);
  return { status: "deferred" as const, messageId: null };
}

type DecisionWork = { job: MailJob; options: SearchServiceOptions; signal?: AbortSignal };

export async function processDecisionJob(context: MailContext, job: MailJob, options: SearchServiceOptions, signal?: AbortSignal) {
  const { stageKey, input } = job.payload as { stageKey: string; input: Omit<InboundMail, "raw" | "decisions"> };
  if (job.jobType !== MAIL_DECIDE_JOB || !job.organizationId || input?.organizationId !== job.organizationId ||
    typeof stageKey !== "string" || !stageKey.startsWith(storagePath(job.organizationId, input.inboxId, "automation-staging/"))) {
    throw new ValidationError("Invalid decision job");
  }
  try {
    let delivery = input;
    if (!input.previousDelivery && input.route && input.providerMessageKey.startsWith("cloudflare:")) {
      if (!job.lockToken) return;
      const { fingerprint } = await mimeContentIdentity(await context.storage.download(stageKey));
      delivery = {
        ...input, previousDelivery: { key: input.providerMessageKey, fingerprint },
        providerMessageKey: "cloudflare:" + envelopeFingerprint(input.route.recipient, input.envelopeSender, fingerprint),
      };
      // A retry after stage cleanup must still have the new identity if the worker lost its lease.
      const [updated] = await context.db.update(backgroundJobs).set({ payload: { stageKey, input: delivery } }).where(and(
        eq(backgroundJobs.id, job.id), eq(backgroundJobs.organizationId, job.organizationId), eq(backgroundJobs.lockToken, job.lockToken),
      )).returning({ id: backgroundJobs.id });
      if (!updated) return;
    }
    // The lazy reader keeps duplicate retries independent of an already deleted stage.
    await ingestInbound(context, { ...delivery, raw: readStoredObject(context.storage, stageKey) }, { job, options, signal });
  } catch (error) {
    if (error instanceof NotFoundError && job.attempts >= job.maxAttempts) {
      console.warn(JSON.stringify({ event: "inbound_decision_unroutable_or_missing", jobId: job.id, organizationId: job.organizationId }));
    }
    throw error;
  }
  await cleanupStage(context, job.organizationId, stageKey);
}

// The prior key established only the recipient and Message-ID. Verify immutable
// content outside the transaction, then promote that exact row under the inbox lock.
async function verifiedPreviousDelivery({ db, storage }: MailContext, mail: InboundMail, prefix: string) {
  if (!mail.previousDelivery) return;
  const scope = and(eq(inboundDedup.inboxId, mail.inboxId),
    eq(inboundDedup.providerMessageKey, prefix + mail.previousDelivery.key));
  const [previous] = await db.select({
    id: inboundDedup.id, messageId: messages.id, key: messages.rawStorageKey, size: messages.rawSize,
  }).from(inboundDedup).innerJoin(messages, and(
    eq(messages.organizationId, mail.organizationId), eq(messages.inboxId, inboundDedup.inboxId),
    eq(messages.id, inboundDedup.messageId), eq(messages.rawIsOriginal, true),
    mail.envelopeSender ? eq(messages.envelopeSender, mail.envelopeSender) : isNull(messages.envelopeSender),
  )).where(scope);
  if (!previous) return;
  const stored = await storage.headObject(previous.key);
  if (!stored || (previous.size !== null && previous.size !== stored.sizeBytes)) return;
  const identity = await mimeContentIdentity(await storage.download(previous.key));
  if (identity.fingerprint !== mail.previousDelivery.fingerprint) return;
  return and(scope, eq(inboundDedup.id, previous.id), eq(inboundDedup.messageId, previous.messageId));
}

export async function ingestInbound(context: MailContext, mail: InboundMail, work?: DecisionWork) {
  if (!mail.providerMessageKey || mail.providerMessageKey.length > 1024) throw new ValidationError("Invalid provider message key");
  const { db, storage } = context;
  const inbox = await getInboundInbox(db, mail);
  const prefix = `${mail.providerConnectionId.length}:${mail.providerConnectionId}:`;
  const scopedKey = prefix + mail.providerMessageKey;
  const recipient = mail.route?.recipient;
  const subaddress = recipient ? subaddressOf(recipient) : null;
  const base = subaddress ? recipient?.replace(/\+[^@]+@/, "@") : recipient;
  const dedupScope = and(eq(inboundDedup.inboxId, inbox.id), eq(inboundDedup.providerMessageKey, scopedKey));
  const [existing] = await db.select({ messageId: inboundDedup.messageId }).from(inboundDedup).where(dedupScope);
  if (existing) {
    if ("cancel" in mail.raw) await mail.raw.cancel();
    else if ("destroy" in mail.raw) mail.raw.destroy();
    return { status: "duplicate" as const, messageId: existing.messageId };
  }

  if (!work && mail.decisions === undefined && (await enabledAutomations(db, inbox)).some(rule => decisionConditions(rule.trigger).length)) {
    return deferInbound(context, mail, scopedKey);
  }
  const verified = await verifiedPreviousDelivery(context, mail, prefix);
  // Older byte-digest rows retain the inbox and tag, but no envelope address for aliases or catch-all routes.
  const legacyScope = (reader: Pick<MailTransaction, "select">, email: string) =>
    verified ?? (mail.legacyProviderMessageKey && base?.toLowerCase() === email.toLowerCase() ? and(
      eq(inboundDedup.inboxId, inbox.id), eq(inboundDedup.providerMessageKey, prefix + mail.legacyProviderMessageKey),
      exists(reader.select({ id: messages.id }).from(messages).where(and(
        eq(messages.inboxId, inbox.id), eq(messages.id, inboundDedup.messageId),
        subaddress === null ? isNull(messages.subaddress) : eq(messages.subaddress, subaddress),
      ))),
    ) : undefined);
  const id = crypto.randomUUID();
  const rawStorageKey = storagePath(inbox.organizationId, inbox.id, `raw/${id}.eml`);
  const staged = [rawStorageKey];
  const cleanup = await stageUploads(db, inbox.organizationId, staged);
  const parts: Array<typeof attachments.$inferInsert> = [];
  const inline = new Map<string, string>();
  try {
    const raw = await storage.upload(rawStorageKey, limitMimeSource(mail.raw), { contentType: "message/rfc822" });
    const parsed = await parseMime(await storage.download(rawStorageKey), async (part) => {
      const partId = crypto.randomUUID();
      const storageKey = storagePath(inbox.organizationId, inbox.id, `attachment/${partId}`);
      await cleanup.add(storageKey);
      const metadata = await storage.upload(storageKey, part.content, { contentType: part.contentType });
      parts.push({
        id: partId, messageId: id, storageKey, filename: part.filename, mimeType: part.contentType,
        size: metadata.sizeBytes, contentId: part.contentId, contentDisposition: part.disposition,
      });
      const url = inlineAttachmentPath(partId, part.contentType);
      if (url && part.contentId && !inline.has(part.contentId)) inline.set(part.contentId, url);
    });
    const sender = parsed.from[0];
    const senderAddress = sender?.address ?? "";
    const recipients = [parsed.to, parsed.cc, parsed.bcc];
    const senders = [senderAddress, ...(mail.envelopeSender ? [mail.envelopeSender] : [])];
    const blocked = async (reader: Pick<MailTransaction, "select">) => {
      const rules = await reader.select().from(inboxAccessRules).where(eq(inboxAccessRules.inboxId, inbox.id));
      return senders.some(address => !isInboxAddressAllowed(rules, "receive", address));
    };
    const factsFor = (target: typeof inbox) => buildMessageFacts({ ...parsed, attachments: parts, size: raw.sizeBytes }, mail.route, target);
    let decisions = mail.decisions;
    const legacy = work && legacyScope(db, inbox.email);
    const alreadyDelivered = legacy && (await db.select({ id: inboundDedup.messageId }).from(inboundDedup).where(legacy)).length;
    if (work && !alreadyDelivered && !await blocked(db)) {
      const leaves = (await enabledAutomations(db, inbox)).flatMap(rule => decisionConditions(rule.trigger));
      if (leaves.length) {
        const request = decisionInput(factsFor(inbox), leaves);
        try {
          decisions = await new AIProviderSettings(db, context.authz, work.options).decide(request, work.signal);
        } catch (error) {
          if (work.job.attempts < work.job.maxAttempts) throw error;
          decisions = new Map(request.questions.map(q => [q.key, "error" as const]));
        }
      }
    }
    work?.signal?.throwIfAborted();
    const result = await db.transaction(async (tx) => {
      const [workspace] = await tx.select({ id: organization.id }).from(organization)
        .where(eq(organization.id, mail.organizationId)).for("share");
      if (!workspace) throw new InboundRouteChangedError();
      const current = await getInboundInbox(tx, mail, true);
      const [duplicate] = await tx.select({ messageId: inboundDedup.messageId }).from(inboundDedup).where(dedupScope);
      if (duplicate) return { status: "duplicate" as const, messageId: duplicate.messageId };
      // Every successful path below commits a dedup record. Retire stale owners
      // atomically, including a worker still resolving its final attempt.
      if (!work) await retireDecision(tx, mail, scopedKey);
      const previous = legacyScope(tx, current.email);
      if (previous) {
        const [legacy] = await tx.update(inboundDedup).set({ providerMessageKey: scopedKey })
          .where(previous).returning({ messageId: inboundDedup.messageId });
        if (legacy) return { status: "duplicate" as const, messageId: legacy.messageId };
      }
      if (await blocked(tx)) {
        await tx.insert(inboundDedup).values({ inboxId: inbox.id, providerMessageKey: scopedKey });
        return { status: "blocked" as const, messageId: null };
      }
      const enabled = await enabledAutomations(tx, current);
      const plan = enabled.length ? automationPlan(enabled, factsFor(current), decisions) : [];
      await cleanup.commit(tx);
      if (plan[0] && !plan[0].unavailable && plan[0].actions[0]?.type === "drop") {
        await tx.insert(inboundDedup).values({ inboxId: current.id, providerMessageKey: scopedKey });
        // Platform jobs survive organization deletion and retry if the immediate cleanup fails.
        await tx.insert(backgroundJobs).values(staged.map(key => ({
          jobType: STORAGE_DELETE_JOB, idempotencyKey: key, payload: { key, organizationId: current.organizationId },
          maxAttempts: 24,
        })));
        for (const match of plan) await applyAutomation(tx, current, null, match);
        return { status: "dropped" as const, messageId: null };
      }
      const date = parsed.date ?? new Date();
      const threadId = await saveThread(tx, current, await findThread(tx, current.id, parsed, date), parsed.subject,
        [senderAddress, ...recipients.flat().map(({ address }) => address)].filter(Boolean), date);
      await tx.insert(messages).values({
        id, organizationId: current.organizationId, inboxId: current.id, threadId, rawStorageKey,
        inboundProviderConnectionId: mail.providerConnectionId, rawIsOriginal: mail.originalRaw ?? true,
        subaddress, envelopeRecipient: recipient ?? current.email, envelopeSender: mail.envelopeSender, rawSize: raw.sizeBytes,
        messageId: parsed.messageId, inReplyTo: parsed.inReplyTo, references: parsed.references, headersJson: parsed.headers,
        fromAddress: senderAddress, fromName: sender?.name, replyTo: parsed.replyTo, subject: parsed.subject,
        textBody: parsed.text, htmlBody: parsed.html,
        sanitizedHtml: parsed.html ? sanitizeEmailHtml(parsed.html, (cid) => inline.get(cid)) : null,
        recipientSearchText: recipients.flat().map(({ address, name }) => `${address} ${name ?? ""}`).join(" "),
        direction: "inbound", status: "received", messageAt: date,
      });
      const rows = (["to", "cc", "bcc"] as const).flatMap((kind) => parsed[kind].map(({ address, name }, position) =>
        ({ messageId: id, kind, email: address, name, position })));
      if (rows.length) await tx.insert(messageRecipients).values(rows);
      if (parts.length) await tx.insert(attachments).values(parts);
      await tx.insert(inboundDedup).values({ inboxId: inbox.id, providerMessageKey: scopedKey, messageId: id });
      await tx.insert(outboxEvents).values({
        organizationId: current.organizationId, inboxId: current.id, eventType: "message.received", metadata: { messageId: id, threadId },
      });
      for (const match of plan) await applyAutomation(tx, current, id, match);
      if (parts.length) await tx.insert(backgroundJobs).values(parts.map((part) => ({
        organizationId: current.organizationId, jobType: ATTACHMENT_EXTRACT_JOB, idempotencyKey: part.id,
        payload: { attachmentId: part.id! },
      })));
      return { status: "received" as const, messageId: id };
    });
    if (result.status !== "received") await discardUnreferenced(context, staged);
    return result;
  } catch (error) {
    await cleanup.discard(storage);
    throw error;
  }
}

function preventAutomationLoop(message: typeof messages.$inferSelect, mailboxAddresses: Set<string>) {
  if (!message.fromAddress || mailboxAddresses.has(message.fromAddress.toLowerCase())
    || /^(?:mailer-daemon|postmaster)@/i.test(message.fromAddress)) return true;
  return message.headersJson.some(({ name, value }) => (
    (/^auto-submitted$/i.test(name) && value.split(";")[0]?.trim().toLowerCase() !== "none")
    || (/^return-path$/i.test(name) && value.trim() === "<>")
    || (/^precedence$/i.test(name) && /^(bulk|list|junk)$/i.test(value.trim()))
    || /^list-id$/i.test(name)
    || (/^x-auto-response-suppress$/i.test(name) && /\b(?:all|autoreply)\b/i.test(value))
  ));
}

export async function processAutomationJob(context: MailContext, job: MailJob): Promise<void> {
  if (job.jobType !== MAIL_AUTOMATION_JOB || !job.organizationId || typeof job.payload.messageId !== "string" || !job.lockToken) return;
  const { db } = context;
  const [source] = await db.select({ message: messages, inbox: inboxes }).from(messages)
    .innerJoin(inboxes, and(eq(inboxes.id, messages.inboxId), eq(inboxes.organizationId, messages.organizationId)))
    .innerJoin(backgroundJobs, and(eq(backgroundJobs.id, job.id), eq(backgroundJobs.lockToken, job.lockToken),
      eq(backgroundJobs.status, "running"), sql`${backgroundJobs.leaseExpiresAt} > now()`))
    .where(and(eq(messages.id, job.payload.messageId), eq(messages.organizationId, job.organizationId), eq(messages.direction, "inbound")));
  if (!source) return;
  const { message, inbox } = source;
  const { runId, actionId, legacy } = job.payload;
  if (typeof runId !== "string") {
    // Pre-0008 jobs have no run. Only consider unedited migrated rules.
    await db.transaction(async tx => {
      await tx.select({ id: organization.id }).from(organization).where(eq(organization.id, inbox.organizationId)).for("share");
      await tx.select({ id: messages.id }).from(messages).where(eq(messages.id, message.id)).for("update");
      const recipients = await tx.select().from(messageRecipients).where(eq(messageRecipients.messageId, message.id));
      const parts = await tx.select({ filename: attachments.filename, mimeType: attachments.mimeType,
        contentDisposition: attachments.contentDisposition }).from(attachments).where(eq(attachments.messageId, message.id));
      const facts = storedMessageFacts(message, inbox.email, recipients, parts);
      for (const rule of automationPlan(await enabledAutomations(tx, inbox, true), facts)) {
        if (job.payload.labelsApplied && rule.actions[0]?.type === "addLabels") continue;
        const [applied] = await tx.select({ id: outboxEvents.id }).from(outboxEvents).where(and(
          eq(outboxEvents.inboxId, inbox.id), eq(outboxEvents.eventType, "automation.applied"),
          eq(sql`${outboxEvents.metadata}->>'messageId'`, message.id), eq(sql`${outboxEvents.metadata}->>'ruleId'`, rule.id),
        )).limit(1);
        if (!applied) await applyAutomation(tx, inbox, message.id, rule, true);
      }
    });
    return;
  }
  const scope = and(eq(automationRuns.id, runId), eq(automationRuns.organizationId, inbox.organizationId),
    eq(automationRuns.inboxId, inbox.id), eq(automationRuns.messageId, message.id));
  const [match] = await db.select({ rule: automations, run: automationRuns }).from(automationRuns)
    .innerJoin(automations, eq(automations.id, automationRuns.automationId)).where(scope);
  if (!match || !match.run.actionResults.some(r => r.actionId === actionId && r.status === "queued")) return;
  const { rule, run } = match;
  async function finish(status: "done" | "failed" | "skipped", error?: string) {
    await db.transaction(async tx => {
      const [current] = await tx.select().from(automationRuns).where(scope).for("update");
      if (!current) return;
      const results = current.actionResults;
      const result = results.find(r => r.actionId === actionId);
      if (!result || result.status !== "queued") return;
      result.status = status;
      if (error) result.error = error;
      const failures = results.filter(r => r.status === "failed").length;
      await tx.update(automationRuns).set({ actionResults: results,
        status: !failures ? "applied" : failures === results.length ? "failed" : "partial" }).where(scope);
    });
    if (error) console.warn(JSON.stringify({ event: "automation_send_failed", reason: error, inboxId: inbox.id, automationId: rule.id, actionId }));
  }
  if (!inbox.active || !rule.enabled || rule.revision !== run.revision || (rule.inboxIds && !rule.inboxIds.includes(inbox.id))) {
    return finish("skipped");
  }
  const action = (await parseStoredAutomation(db, rule))?.actions.find(a => a.id === actionId);
  if (!action || (action.type !== "autoReply" && action.type !== "forward")) return finish("skipped");
  const aliases = await db.select({ email: inboxAliases.email }).from(inboxAliases)
    .where(and(eq(inboxAliases.inboxId, inbox.id), eq(inboxAliases.active, true)));
  const mailbox = new Set([inbox.email, ...aliases.map(a => a.email)].map(email => email.toLowerCase()));
  if (preventAutomationLoop(message, mailbox)) return finish("skipped");
  const returnPath = message.headersJson.find(h => /^return-path$/i.test(h.name))?.value.trim().replace(/^<|>$/g, "");
  const targets = action.type === "forward" ? action.to : [returnPath || message.fromAddress];
  const to = mailAddressSchema.array().safeParse(targets.map(address => ({ address })));
  if (!to.success || to.data.some(a => mailbox.has(a.address.toLowerCase()))) return finish("skipped");
  const fingerprint = legacy ? mailFingerprint({ messageId: message.id, ruleId: rule.id }) : mailFingerprint({ runId, actionId });
  try {
    await queueOutbound(context, {
      inboxId: inbox.id, fingerprint, idempotencyKey: legacy ? `automation:${fingerprint}` : job.idempotencyKey!,
      automation: { id: rule.id, revision: run.revision }, threadId: message.threadId, to: to.data,
      references: [...new Set([...message.references, ...(message.messageId ? [message.messageId] : [])])], inReplyTo: message.messageId,
      mode: action.type === "autoReply" ? "auto-reply" : "auto-forward",
      subject: action.type === "autoReply" ? action.subject ?? `Re: ${message.subject}` : `Fwd: ${message.subject}`,
      textBody: action.type === "autoReply" ? action.text : forwardedText(message),
      htmlBody: action.type === "forward" ? forwardedHtml(message) : undefined,
      sourceAttachments: action.type === "forward"
        ? await db.select().from(attachments).where(eq(attachments.messageId, message.id)) : undefined,
    }, undefined, inbox.organizationId);
  } catch (error) {
    const reason = error instanceof NoSendingProviderError ? "no_send_provider"
      : error instanceof AutomationBudgetError ? "rate limited"
      : error instanceof ForbiddenError ? "forbidden"
      : error instanceof ConflictError || error instanceof ValidationError ? "invalid send" : undefined;
    if (!reason && job.attempts < job.maxAttempts) throw error;
    await finish("failed", reason ?? "send failed");
    await failBackgroundJob(db, job.id, job.lockToken, { safeError: reason ?? "send failed" });
    return;
  }
  await finish("done");
}

export function forwardedText(message: typeof messages.$inferSelect, introduction?: string | null): string {
  return [introduction, "---------- Forwarded message ----------", `From: ${message.fromAddress}`,
    `Date: ${message.messageAt.toISOString()}`, `Subject: ${message.subject}`, "", message.textBody ?? ""]
    .filter((line) => line !== null && line !== undefined).join("\n");
}

export function forwardedHtml(
  message: typeof messages.$inferSelect, introductionHtml?: string | null, introductionText?: string | null,
): string | null | undefined {
  if (!message.htmlBody) return introductionHtml;
  const original = sanitizeEmailHtml(message.htmlBody);
  if (!original) return introductionHtml;
  const escapedText = introductionText?.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const introduction = introductionHtml ?? (escapedText ? `<p>${escapedText}</p>` : "");
  return `${introduction}<blockquote>${original}</blockquote>`;
}
