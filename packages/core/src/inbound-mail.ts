import {
  attachments, backgroundJobs, domains, failBackgroundJob, inboxAccessRules, inboxAliases, inboxAutomationRules, inboxes, inboundDedup, labels,
  messageLabels, messageRecipients, messages, organization, outboxEvents, providerConnections, threads,
} from "@openagentinbox/db";
import { limitMimeSource, normalizeSubject, parseMime, sanitizeEmailHtml, type MimeSource, type ParsedMessage } from "@openagentinbox/mail-engine";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@openagentinbox/shared";
import { and, desc, eq, exists, inArray, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { ATTACHMENT_EXTRACT_JOB } from "./attachment-service";
import { domainOf, inboundTargets, subaddressOf } from "./inbound-routing";
import { inboxAutomationRuleSchema, isInboxAddressAllowed, matchesInboxAddress } from "./inbox-service";
import { mailAddressSchema } from "./mail-input";
import { discardUnreferenced, inlineAttachmentPath, storagePath, type MailContext, type MailTransaction } from "./mail-storage";
import { mailFingerprint, NoSendingProviderError, queueOutbound, saveThread } from "./outbound-mail";

export const MAIL_AUTOMATION_JOB = "mail.automation";

export type InboundMail = {
  organizationId: string;
  inboxId: string;
  route?: { domainId: string; recipient: string };
  providerConnectionId: string;
  providerMessageKey: string;
  legacyProviderMessageKey?: string;
  raw: MimeSource;
  envelopeSender?: string;
  originalRaw?: boolean;
};

type MailJob = typeof backgroundJobs.$inferSelect;
type AutomationRule = typeof inboxAutomationRules.$inferSelect;

function matchingAutomationRule(rule: AutomationRule, fromAddress: string, subject: string, recipients: readonly string[]) {
  const parsed = inboxAutomationRuleSchema.safeParse({
    name: rule.name, action: rule.action, conditions: rule.conditions, options: rule.options,
  });
  if (!parsed.success) return;
  const { from, recipient, subjectContains } = parsed.data.conditions ?? {};
  if (from && !matchesInboxAddress(from, fromAddress)) return;
  if (recipient && !recipients.some((email) => matchesInboxAddress(recipient, email))) return;
  if (subjectContains && !subject.toLowerCase().includes(subjectContains.toLowerCase())) return;
  return parsed.data;
}

async function applyLabel(tx: MailTransaction, inboxId: string, messageId: string, labelId: string) {
  const [label] = await tx.select({ id: labels.id }).from(labels)
    .where(and(eq(labels.id, labelId), eq(labels.inboxId, inboxId))).for("key share");
  if (label) await tx.insert(messageLabels).values({ inboxId, messageId, labelId }).onConflictDoNothing();
}

async function recordAutomationApplied(tx: MailTransaction, inbox: typeof inboxes.$inferSelect, messageId: string, ruleId: string) {
  await tx.insert(outboxEvents).values({
    organizationId: inbox.organizationId, inboxId: inbox.id, eventType: "automation.applied",
    metadata: { messageId, ruleId },
  });
}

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
  if (!result) throw new NotFoundError();
  if (mail.route) {
    const [target] = await inboundTargets(db, mail.organizationId, [result.domain], [mail.route.recipient]);
    if (target?.inboxId !== mail.inboxId) throw new NotFoundError();
  }
  return result.inbox;
}

const replySubject = /^(?:re|aw|sv)(?:\[\d+\])?\s*:/iu;
const dayMs = 24 * 60 * 60 * 1_000;

async function findThread(tx: MailTransaction, inboxId: string, parsed: ParsedMessage, date: Date): Promise<string | undefined> {
  const linkedIds = [...new Set([parsed.inReplyTo, ...parsed.references.slice().reverse()].filter((id): id is string => !!id))];
  if (linkedIds.length) {
    const found = await tx.select({ externalId: messages.messageId, deliveredId: messages.deliveredMessageId, threadId: messages.threadId }).from(messages)
      .where(and(eq(messages.inboxId, inboxId), or(inArray(messages.messageId, linkedIds), inArray(messages.deliveredMessageId, linkedIds))))
      .orderBy(desc(messages.createdAt), desc(messages.id));
    for (const id of linkedIds) {
      const parent = found.find(({ externalId, deliveredId }) => externalId === id || deliveredId === id);
      if (parent) return parent.threadId;
    }
  }
  if (parsed.messageId) {
    const [child] = await tx.select({ threadId: messages.threadId }).from(messages).where(and(eq(messages.inboxId, inboxId),
      or(eq(messages.inReplyTo, parsed.messageId), sql`${parsed.messageId} = any(${messages.references})`)))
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

export async function ingestInbound(context: MailContext, mail: InboundMail) {
  if (!mail.providerMessageKey || mail.providerMessageKey.length > 1024) throw new ValidationError("Invalid provider message key");
  const { db, storage } = context;
  const inbox = await getInboundInbox(db, mail);
  const prefix = `${mail.providerConnectionId.length}:${mail.providerConnectionId}:`;
  const scopedKey = prefix + mail.providerMessageKey;
  const dedupScope = and(eq(inboundDedup.inboxId, inbox.id), eq(inboundDedup.providerMessageKey, scopedKey));
  const [existing] = await db.select({ messageId: inboundDedup.messageId }).from(inboundDedup).where(dedupScope);
  if (existing) {
    if ("cancel" in mail.raw) await mail.raw.cancel();
    else if ("destroy" in mail.raw) mail.raw.destroy();
    return { status: "duplicate" as const, messageId: existing.messageId };
  }

  const id = crypto.randomUUID();
  const rawStorageKey = storagePath(inbox.organizationId, inbox.id, `raw/${id}.eml`);
  const staged = [rawStorageKey];
  const parts: Array<typeof attachments.$inferInsert> = [];
  const inline = new Map<string, string>();
  try {
    await storage.upload(rawStorageKey, limitMimeSource(mail.raw), { contentType: "message/rfc822" });
    const parsed = await parseMime(await storage.download(rawStorageKey), async (part) => {
      const partId = crypto.randomUUID();
      const storageKey = storagePath(inbox.organizationId, inbox.id, `attachment/${partId}`);
      staged.push(storageKey);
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
    const result = await db.transaction(async (tx) => {
      const [workspace] = await tx.select({ id: organization.id }).from(organization)
        .where(eq(organization.id, mail.organizationId)).for("share");
      if (!workspace) throw new NotFoundError();
      const current = await getInboundInbox(tx, mail, true);
      const [duplicate] = await tx.select({ messageId: inboundDedup.messageId }).from(inboundDedup).where(dedupScope);
      if (duplicate) return { status: "duplicate" as const, messageId: duplicate.messageId };
      const recipient = mail.route?.recipient;
      const subaddress = recipient ? subaddressOf(recipient) : null;
      const base = subaddress ? recipient?.replace(/\+[^@]+@/, "@") : recipient;
      // Legacy rows retain the inbox and tag, but no envelope address for aliases or catch-all routes.
      if (mail.legacyProviderMessageKey && base?.toLowerCase() === current.email.toLowerCase()) {
        const [legacy] = await tx.update(inboundDedup).set({ providerMessageKey: scopedKey }).where(and(
          eq(inboundDedup.inboxId, inbox.id), eq(inboundDedup.providerMessageKey, prefix + mail.legacyProviderMessageKey),
          exists(tx.select({ id: messages.id }).from(messages).where(and(
            eq(messages.inboxId, current.id), eq(messages.id, inboundDedup.messageId),
            subaddress === null ? isNull(messages.subaddress) : eq(messages.subaddress, subaddress),
          ))),
        )).returning({ messageId: inboundDedup.messageId });
        if (legacy) return { status: "duplicate" as const, messageId: legacy.messageId };
      }
      const rules = await tx.select().from(inboxAccessRules).where(eq(inboxAccessRules.inboxId, inbox.id));
      const checkedSenders = [senderAddress, ...(mail.envelopeSender ? [mail.envelopeSender] : [])];
      if (checkedSenders.some((address) => !isInboxAddressAllowed(rules, "receive", address))) {
        await tx.insert(inboundDedup).values({ inboxId: inbox.id, providerMessageKey: scopedKey });
        return { status: "blocked" as const, messageId: null };
      }
      const date = parsed.date ?? new Date();
      const threadId = await saveThread(tx, current, await findThread(tx, current.id, parsed, date), parsed.subject,
        [senderAddress, ...recipients.flat().map(({ address }) => address)].filter(Boolean), date);
      await tx.insert(messages).values({
        id, organizationId: current.organizationId, inboxId: current.id, threadId, rawStorageKey,
        inboundProviderConnectionId: mail.providerConnectionId, rawIsOriginal: mail.originalRaw ?? true,
        subaddress,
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
      // Webhook matching can start as soon as the received event commits.
      const labelRules = await tx.select().from(inboxAutomationRules).where(and(
        eq(inboxAutomationRules.inboxId, current.id), eq(inboxAutomationRules.enabled, true), eq(inboxAutomationRules.action, "label"),
      )).orderBy(inboxAutomationRules.createdAt, inboxAutomationRules.id);
      const recipientAddresses = rows.map(({ email }) => email);
      for (const rule of labelRules) {
        const matched = matchingAutomationRule(rule, senderAddress, parsed.subject, recipientAddresses);
        if (matched?.action !== "label") continue;
        await applyLabel(tx, current.id, id, matched.options.labelId);
        await recordAutomationApplied(tx, current, id, rule.id);
      }
      await tx.insert(backgroundJobs).values([
        { organizationId: current.organizationId, jobType: MAIL_AUTOMATION_JOB, idempotencyKey: id, payload: { messageId: id, labelsApplied: true } },
        ...parts.map((part) => ({
          organizationId: current.organizationId, jobType: ATTACHMENT_EXTRACT_JOB, idempotencyKey: part.id,
          payload: { attachmentId: part.id! },
        })),
      ]);
      return { status: "received" as const, messageId: id };
    });
    if (result.status !== "received") await discardUnreferenced(context, staged);
    return result;
  } catch (error) {
    await discardUnreferenced(context, staged);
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
    .innerJoin(inboxes, and(eq(inboxes.id, messages.inboxId), eq(inboxes.active, true)))
    .innerJoin(backgroundJobs, and(eq(backgroundJobs.id, job.id), eq(backgroundJobs.lockToken, job.lockToken),
      eq(backgroundJobs.status, "running"), sql`${backgroundJobs.leaseExpiresAt} > now()`))
    .where(and(eq(messages.id, job.payload.messageId), eq(messages.organizationId, job.organizationId), eq(messages.direction, "inbound")));
  if (!source) return;
  const { message, inbox } = source;
  const [rules, recipients, aliases] = await Promise.all([
    db.select().from(inboxAutomationRules).where(and(eq(inboxAutomationRules.inboxId, inbox.id), eq(inboxAutomationRules.enabled, true)))
      .orderBy(inboxAutomationRules.createdAt, inboxAutomationRules.id),
    db.select({ email: messageRecipients.email }).from(messageRecipients).where(eq(messageRecipients.messageId, message.id)),
    db.select({ email: inboxAliases.email }).from(inboxAliases).where(and(eq(inboxAliases.inboxId, inbox.id), eq(inboxAliases.active, true))),
  ]);
  const mailboxAddresses = new Set([inbox.email, ...aliases.map(({ email }) => email)].map((email) => email.toLowerCase()));
  const recipientAddresses = recipients.map(({ email }) => email);
  let missingProvider = false;
  for (const rule of rules) {
    // Jobs queued before label assignment moved to ingestion still apply their label rules here.
    if (rule.action === "label" && job.payload.labelsApplied === true) continue;
    const parsedRule = matchingAutomationRule(rule, message.fromAddress, message.subject, recipientAddresses);
    if (!parsedRule) continue;
    if (parsedRule.action === "label" || parsedRule.action === "filter") {
      await db.transaction(async (tx) => {
        await tx.select({ id: messages.id }).from(messages).where(eq(messages.id, message.id)).for("update");
        const [applied] = await tx.select({ id: outboxEvents.id }).from(outboxEvents).where(and(
          eq(outboxEvents.inboxId, inbox.id), eq(outboxEvents.eventType, "automation.applied"),
          eq(sql`${outboxEvents.metadata}->>'messageId'`, message.id), eq(sql`${outboxEvents.metadata}->>'ruleId'`, rule.id),
        )).limit(1);
        if (applied) return;
        if (parsedRule.action === "label") {
          await applyLabel(tx, inbox.id, message.id, parsedRule.options.labelId);
        } else {
          const { read, archive } = parsedRule.options;
          const now = new Date();
          await tx.update(messages).set({
            readAt: read === undefined ? undefined : read ? now : null,
            archivedAt: archive === undefined ? undefined : archive ? now : null, updatedAt: now,
          }).where(eq(messages.id, message.id));
        }
        await recordAutomationApplied(tx, inbox, message.id, rule.id);
      });
      continue;
    }
    if (preventAutomationLoop(message, mailboxAddresses)) continue;
    const fingerprint = mailFingerprint({ messageId: message.id, ruleId: rule.id });
    const references = [...new Set([...message.references, ...(message.messageId ? [message.messageId] : [])])];
    const returnPath = message.headersJson.find(({ name }) => /^return-path$/i.test(name))?.value?.trim().replace(/^<|>$/g, "");
    const to = mailAddressSchema.safeParse({
      address: parsedRule.action === "reply" ? returnPath || message.fromAddress : parsedRule.options.to,
    });
    if (!to.success || mailboxAddresses.has(to.data.address.toLowerCase())) continue;
    try {
      await queueOutbound(context, {
        inboxId: inbox.id, idempotencyKey: `automation:${fingerprint}`, fingerprint, threadId: message.threadId,
        to: [to.data], references, inReplyTo: message.messageId,
        mode: parsedRule.action === "reply" ? "auto-reply" : "auto-forward",
        subject: parsedRule.action === "reply" ? parsedRule.options.subject ?? `Re: ${message.subject}` : `Fwd: ${message.subject}`,
        textBody: parsedRule.action === "reply" ? parsedRule.options.text : forwardedText(message),
        htmlBody: parsedRule.action === "forward" ? forwardedHtml(message) : undefined,
        sourceAttachments: parsedRule.action === "forward"
          ? await db.select().from(attachments).where(eq(attachments.messageId, message.id)) : undefined,
      }, undefined, inbox.organizationId);
    } catch (error) {
      if (error instanceof NoSendingProviderError) {
        missingProvider = true;
        console.warn(JSON.stringify({
          event: "automation_send_failed", reason: "no_send_provider", inboxId: inbox.id, ruleId: rule.id,
        }));
      } else if (!(error instanceof ForbiddenError || error instanceof ConflictError)) {
        throw error;
      }
    }
  }
  if (missingProvider) await failBackgroundJob(db, job.id, job.lockToken, { safeError: "no_send_provider" });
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
