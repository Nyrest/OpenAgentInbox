import { PGlite } from "@electric-sql/pglite";
import {
  attachments, backgroundJobs, claimBackgroundJob, completeBackgroundJob, createDbClient, deliveryEvents, failBackgroundJob,
  inboxAccessRules, inboxAutomationRules, inboxes, member, messages, organization, outboundAttempts, outboxEvents, providerConnections,
  runMigrations, scheduledMessages, user,
} from "@openagentinbox/db";
import { composeMimeBytes, parseMime } from "@openagentinbox/mail-engine";
import { ProviderError, type OutboundMessage, type OutboundProvider } from "@openagentinbox/providers";
import { ConflictError, ForbiddenError, type ActorContext } from "@openagentinbox/shared";
import { MemoryStreamingStorage } from "@openagentinbox/storage";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { AttachmentService } from "../src/attachment-service";
import { AuthzService } from "../src/authz";
import { DraftService } from "../src/draft-service";
import { MAIL_AUTOMATION_JOB } from "../src/inbound-mail";
import { MessageService } from "../src/message-service";
import { MAIL_SEND_JOB } from "../src/outbound-mail";

const client = createDbClient({ pglite: new PGlite() });
const { db } = client;
const storage = new MemoryStreamingStorage();
const authz = new AuthzService(db, {
  verifySession: async () => null, verifyApiKey: async () => null, verifyOAuthToken: async () => null,
});
const mail = new MessageService(db, authz, storage);
const drafts = new DraftService(db, authz, mail);
const parts = new AttachmentService(db, authz, storage);
const owner: ActorContext = { credential: "session", userId: "mail-owner", scopes: [] };
const stranger: ActorContext = { credential: "session", userId: "mail-stranger", scopes: [] };
const inboxId = "mail-inbox";
const sender = { address: "sender@example.org" };
const recipient = { address: "mailbox@example.org" };
const secondRecipient = { address: "second@example.org" };

beforeAll(async () => {
  await runMigrations(db);
  await db.insert(user).values([
    { id: owner.userId!, name: "Owner", email: "mail-owner@example.org" },
    { id: stranger.userId!, name: "Stranger", email: "mail-stranger@example.org" },
  ]);
  await db.insert(organization).values([
    { id: "mail-org", name: "Mail Tenant", slug: "mail-tenant" },
    { id: "other-org", name: "Other Tenant", slug: "other-tenant" },
  ]);
  await db.insert(member).values([
    { id: "mail-tenant-member", organizationId: "mail-org", userId: owner.userId!, role: "owner" },
    { id: "other-tenant-member", organizationId: "other-org", userId: stranger.userId!, role: "owner" },
  ]);
  await db.insert(providerConnections).values([
    { id: "imap-test", organizationId: "mail-org", direction: "inbound", driver: "imap", name: "IMAP", encryptedConfig: { encrypted: "fixture" } },
    { id: "smtp-test", organizationId: "mail-org", direction: "outbound", driver: "smtp", name: "SMTP", encryptedConfig: { encrypted: "fixture" } },
  ]);
  await db.insert(inboxes).values({
    id: inboxId, organizationId: "mail-org", email: recipient.address, inboundProviderId: "imap-test", outboundProviderId: "smtp-test",
  });
}, 30_000);

afterAll(async () => client.close());

const receive = (key: string, raw: Uint8Array) => mail.ingest({ inboxId, providerConnectionId: "imap-test", providerMessageKey: key, raw });
const claim = (jobType: string) => claimBackgroundJob(db, { jobTypes: [jobType], workerId: "test-worker", leaseMs: 60_000 });
const adapter = (send: OutboundProvider["send"]): OutboundProvider => ({
  driver: "smtp",
  capabilities: {
    supportsRawMime: true, supportsDeliveryEvents: false, supportsComplaintEvents: false, supportsBounceEvents: false,
    supportsCustomHeaders: true, supportsAttachments: true, supportsIdempotency: false, supportsTags: false,
    deliveryTrackingMode: "acceptance_only",
  },
  testConnection: async () => {},
  send,
});

async function finishSend(send: OutboundProvider["send"]) {
  const job = await claim(MAIL_SEND_JOB);
  if (!job?.lockToken) throw new Error("Expected a claimed outbound job");
  const { retryAt } = await mail.processSend(job, () => adapter(send));
  if (retryAt) await failBackgroundJob(db, job.id, job.lockToken, { retryAt, safeError: "Temporary submission failure" });
  else await completeBackgroundJob(db, job.id, job.lockToken);
  return { job, retryAt };
}

test("ingests and threads MIME once, streams attachments, and isolates list/read access", async () => {
  const raw = await composeMimeBytes({
    from: sender, to: [recipient], subject: "Fixture message", messageId: "<fixture-parent@example.org>", text: "barometer",
    html: '<img src="cid:pixel@example.org"><script>stop()</script><img src="https://third-party.example.org">',
    attachments: [{ filename: "pixel.png", contentType: "image/png", cid: "pixel@example.org", content: new Uint8Array([1, 2, 3]) }],
  });
  const received = await Promise.all([receive("uid-1", raw), receive("uid-1", raw)]);
  expect(received.map(({ status }) => status).sort()).toEqual(["duplicate", "received"]);
  const id = received[0]!.messageId!;
  const child = await receive("uid-2", await composeMimeBytes({
    from: sender, to: [recipient], subject: "Re: Fixture message", messageId: "<fixture-child@example.org>",
    inReplyTo: "<fixture-parent@example.org>", references: ["<fixture-parent@example.org>"], text: "child",
  }));
  const message = await mail.getMessage(owner, { inboxId, messageId: id });
  expect(message.sanitizedHtml).toContain("/api/attachments/");
  expect(message.sanitizedHtml).not.toMatch(/script|third-party/);
  expect(message.attachments).toHaveLength(1);
  const attachmentId = message.attachments[0]!.id;
  const download = await parts.download(owner, { inboxId, attachmentId });
  expect(new Uint8Array(await new Response(download.body).arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  await expect(parts.download(stranger, { attachmentId })).rejects.toBeInstanceOf(ForbiddenError);
  await expect(mail.getMessage(stranger, { inboxId, messageId: id })).rejects.toBeInstanceOf(ForbiddenError);
  expect((await mail.listMessages(stranger)).items).toEqual([]);
  const thread = await mail.getThread(owner, { inboxId, threadId: message.threadId });
  expect(thread.messages.map(({ id }) => id).sort()).toEqual([child.messageId!, id].sort());
  const first = await mail.listMessages(owner, { inboxId, limit: 1 });
  const second = await mail.listMessages(owner, { inboxId, limit: 1, cursor: first.nextCursor! });
  expect(first.items[0]?.id).not.toBe(second.items[0]?.id);
  expect((await mail.listMessages(owner, { search: "barometer" })).items.map(({ id }) => id)).toEqual([id]);
  const [record] = await db.select().from(messages).where(eq(messages.id, id));
  expect(record?.inboundProviderConnectionId).toBe("imap-test");
  expect(new Uint8Array(await new Response(await storage.download(record!.rawStorageKey)).arrayBuffer())).toEqual(new Uint8Array(raw));
  await mail.setMessageState(owner, { inboxId, messageId: id, read: true, starred: true, archived: true });
  expect((await mail.listMessages(owner, { archived: true, starred: true })).items.map(({ id }) => id)).toEqual([id]);
});

test("subject fallback only joins one recent thread in the inbox sharing the sender", async () => {
  const subject = "Subject convergence";
  const pack = (from: { address: string }, to: { address: string }, subject: string) =>
    composeMimeBytes({ from, to: [to], subject, text: "Threading fixture" });
  const original = await receive("fallback-seed", await pack(sender, recipient, subject));
  const unrelated = await receive("fallback-unrelated", await pack({ address: "elsewhere@example.org" }, recipient, `Re: ${subject}`));
  const fallback = await receive("fallback-real-reply", await pack(sender, recipient, `Re: ${subject}`));
  const seed = await mail.getMessage(owner, { inboxId, messageId: original.messageId! });
  expect((await mail.getMessage(owner, { inboxId, messageId: unrelated.messageId! })).threadId).not.toBe(seed.threadId);
  expect((await mail.getMessage(owner, { inboxId, messageId: fallback.messageId! })).threadId).toBe(seed.threadId);
  await db.insert(inboxes).values({
    id: "mail-second-inbox", organizationId: "mail-org", email: secondRecipient.address, inboundProviderId: "imap-test",
  });
  const otherInbox = await mail.ingest({
    inboxId: "mail-second-inbox", providerConnectionId: "imap-test", providerMessageKey: "other-box-reply",
    raw: await pack(sender, secondRecipient, `Re: ${subject}`),
  });
  expect((await mail.getMessage(owner, { inboxId: "mail-second-inbox", messageId: otherInbox.messageId! })).threadId).not.toBe(seed.threadId);
  await receive("fallback-other-seed", await pack(sender, recipient, subject));
  const ambiguous = await receive("fallback-ambiguous", await pack(sender, recipient, `Re: ${subject}`));
  expect((await mail.getMessage(owner, { inboxId, messageId: ambiguous.messageId! })).threadId).not.toBe(seed.threadId);
});

test("queues idempotently, keeps BCC private in MIME, and records recipient outcomes without delivery claims", async () => {
  const input = { inboxId, to: [sender], bcc: [secondRecipient], subject: "Outbound", textBody: "Hello", idempotencyKey: "outbound-key" };
  const [first, second] = await Promise.all([mail.send(owner, input), mail.send(owner, input)]);
  expect(first.messageId).toBe(second.messageId);
  expect([first.duplicate, second.duplicate].sort()).toEqual([false, true]);
  await expect(mail.send(owner, { ...input, subject: "Different" })).rejects.toBeInstanceOf(ConflictError);
  await finishSend(async (outbound: OutboundMessage) => {
    expect(outbound.bcc).toEqual([secondRecipient.address]);
    const wire = await parseMime(outbound.raw);
    expect(wire.bcc).toEqual([]);
    expect(wire.text?.trim()).toBe("Hello");
    return { messageId: "outbound-provider-id", accepted: [sender.address], rejected: [secondRecipient.address] };
  });
  const [attempt] = await db.select().from(outboundAttempts).where(eq(outboundAttempts.messageId, first.messageId));
  expect(attempt?.status).toBe("accepted");
  const outcomes = await db.select().from(deliveryEvents).where(eq(deliveryEvents.outboundAttemptId, attempt!.id));
  expect(outcomes.map(({ recipientAddress, status }) => [recipientAddress, status]).sort())
    .toEqual([[secondRecipient.address, "failed"], [sender.address, "accepted"]]);
  await mail.recordDeliveryEvents("smtp-test", [{
    id: "signed-bounce", messageId: "outbound-provider-id", status: "bounced",
    recipients: [sender.address], occurredAt: new Date(), type: "bounce",
  }]);
  const [bounce] = await db.select().from(deliveryEvents).where(eq(deliveryEvents.providerEventId, "signed-bounce"));
  expect(bounce?.outboundAttemptId).toBe(attempt!.id);
});

test("retries only a definitive temporary failure and never retries an ambiguous submission", async () => {
  const queued = await mail.send(owner, { inboxId, to: [sender], subject: "Retry", idempotencyKey: "retry" });
  const first = await finishSend(async () => { throw new ProviderError("temporary", "temporary", "451"); });
  expect(first.retryAt).toBeInstanceOf(Date);
  await db.update(backgroundJobs).set({ runAt: new Date(0) }).where(eq(backgroundJobs.id, queued.jobId));
  const second = await finishSend(async () => { throw new ProviderError("ambiguous", "unknown"); });
  expect(second.retryAt).toBeUndefined();
  expect(await claim(MAIL_SEND_JOB)).toBeNull();
  const attempts = await db.select().from(outboundAttempts).where(eq(outboundAttempts.messageId, queued.messageId))
    .orderBy(outboundAttempts.attemptNumber);
  expect(attempts.map(({ status }) => status)).toEqual(["deferred", "unknown"]);
  expect((await mail.getMessage(owner, { inboxId, messageId: queued.messageId })).status).toBe("unknown");
});

test("correlates an early delivery callback once and avoids a second submission after a lease expires", async () => {
  const queued = await mail.send(owner, { inboxId, to: [sender], subject: "Early and late outcomes", idempotencyKey: "lease" });
  const callback = {
    id: "early-delivery", messageId: "early-provider-id", status: "delivered" as const,
    recipients: [sender.address], occurredAt: new Date(), type: "delivery",
  };
  const claimed = await claim(MAIL_SEND_JOB);
  if (!claimed?.lockToken) throw new Error("Expected initial outbound claim");
  let began!: () => void;
  let resume!: () => void;
  const sent = new Promise<void>((resolve) => { began = resolve; });
  const releases = new Promise<void>((resolve) => { resume = resolve; });
  let submissions = 0;
  const initial = mail.processSend(claimed, () => adapter(async () => {
    submissions++;
    began();
    await releases;
    return { messageId: callback.messageId, accepted: [sender.address] };
  }));
  await sent;
  try {
    await mail.recordDeliveryEvents("smtp-test", [callback, callback]);
    const [unlinked] = await db.select().from(deliveryEvents).where(eq(deliveryEvents.providerEventId, callback.id));
    expect(unlinked?.outboundAttemptId).toBeNull();
    await db.update(backgroundJobs).set({ leaseExpiresAt: new Date(0) }).where(eq(backgroundJobs.id, queued.jobId));
    const recovered = await claim(MAIL_SEND_JOB);
    if (!recovered?.lockToken) throw new Error("Expected recovery claim");
    await mail.processSend(recovered, () => adapter(async () => {
      submissions++;
      return { messageId: "must-not-submit" };
    }));
    await completeBackgroundJob(db, recovered.id, recovered.lockToken);
    expect(submissions).toBe(1);
  } finally {
    resume();
    await initial;
  }
  const [attempt] = await db.select().from(outboundAttempts).where(eq(outboundAttempts.messageId, queued.messageId));
  const [linked] = await db.select().from(deliveryEvents).where(eq(deliveryEvents.providerEventId, callback.id));
  expect(linked?.outboundAttemptId).toBe(attempt!.id);
  expect(attempt?.status).toBe("accepted");
  const published = await db.select().from(outboxEvents).where(eq(outboxEvents.eventType, "delivery.delivered"));
  expect(published.filter(({ metadata }) => metadata.messageId === queued.messageId)).toHaveLength(1);
});

test("uploads draft files, checks revisions, and allows rescheduling or cancelling durable snapshots", async () => {
  const draft = await drafts.create(owner, {
    inboxId, subject: "Scheduled snapshot", textBody: "Original", recipients: [{ kind: "to", email: sender.address }],
  });
  const upload = await parts.uploadDraft(owner, { inboxId, draftId: draft.id, filename: "notes.txt", contentType: "text/plain" },
    new Blob(["attachment text"]).stream());
  await expect(drafts.update(owner, { inboxId, draftId: draft.id, revision: draft.revision, subject: "stale" }))
    .rejects.toBeInstanceOf(ConflictError);
  const receipt = await drafts.schedule(owner, {
    inboxId, draftId: draft.id, revision: upload.revision, idempotencyKey: "schedule",
    scheduledAt: new Date(Date.now() + 60_000),
  });
  expect(await claim(MAIL_SEND_JOB)).toBeNull();
  const rescheduledAt = new Date(Date.now() + 120_000);
  const rescheduled = await drafts.reschedule(owner, { inboxId, scheduleId: receipt.scheduledId!, scheduledAt: rescheduledAt });
  expect(rescheduled.scheduledAt).toEqual(rescheduledAt);
  const snapshot = await mail.getMessage(owner, { inboxId, messageId: receipt.messageId });
  expect(snapshot.textBody).toBe("Original");
  expect(snapshot.attachments[0]?.filename).toBe("notes.txt");
  await drafts.remove(owner, { inboxId, draftId: draft.id });
  const [surviving] = await db.select().from(scheduledMessages).where(eq(scheduledMessages.id, receipt.scheduledId!));
  expect(surviving?.draftId).toBeNull();
  expect((await drafts.cancel(owner, { inboxId, scheduleId: receipt.scheduledId! })).status).toBe("cancelled");
  expect(await claim(MAIL_SEND_JOB)).toBeNull();
  const copied = await db.select().from(attachments).where(eq(attachments.messageId, receipt.messageId));
  expect(copied).toHaveLength(1);
});

test("sends the scheduled snapshot after its effective due time even if the draft was edited", async () => {
  const draft = await drafts.create(owner, {
    inboxId, subject: "Scheduled delivery", textBody: "Immutable original", recipients: [{ kind: "to", email: sender.address }],
  });
  const receipt = await drafts.schedule(owner, {
    inboxId, draftId: draft.id, revision: draft.revision, idempotencyKey: "schedule-due",
    scheduledAt: new Date(Date.now() + 60_000),
  });
  await drafts.update(owner, { inboxId, draftId: draft.id, revision: draft.revision, textBody: "Later edit" });
  expect(await claim(MAIL_SEND_JOB)).toBeNull();
  const due = new Date(Date.now() - 1_000);
  await db.update(backgroundJobs).set({ runAt: due }).where(eq(backgroundJobs.id, receipt.jobId));
  await db.update(scheduledMessages).set({ scheduledAt: due }).where(eq(scheduledMessages.id, receipt.scheduledId!));
  await finishSend(async ({ raw }) => {
    expect((await parseMime(raw)).text?.trim()).toBe("Immutable original");
    return { messageId: "scheduled-delivery-id", accepted: [sender.address] };
  });
  expect((await drafts.listScheduled(owner, { inboxId })).items.find(({ id }) => id === receipt.scheduledId)?.status).toBe("sent");
});

test("forwards HTML-only mail with a sanitized body and records reconstructed MIME provenance", async () => {
  const received = await mail.ingest({
    inboxId, providerConnectionId: "imap-test", providerMessageKey: "html-only", originalRaw: false,
    raw: await composeMimeBytes({
      from: sender, to: [recipient], subject: "HTML original",
      html: '<p>Keep this content</p><script>removeMe()</script><img src="https://third-party.example.org">',
    }),
  });
  const source = await mail.getMessage(owner, { inboxId, messageId: received.messageId! });
  expect(source.rawIsOriginal).toBe(false);
  await mail.forward(owner, { inboxId, messageId: source.id, to: [secondRecipient], idempotencyKey: "forward-html" });
  await finishSend(async ({ raw }) => {
    const forwarded = await parseMime(raw);
    expect(forwarded.html).toContain("Keep this content");
    expect(forwarded.html).not.toMatch(/removeMe|third-party/);
    return { messageId: "forward-provider-id", accepted: [secondRecipient.address] };
  });
});

test("enforces receive/reply rules and suppresses auto-reply loops", async () => {
  await db.insert(inboxAccessRules).values({ inboxId, operation: "receive", action: "block", pattern: "@blocked.example.org" });
  const blocked = await receive("blocked-message", await composeMimeBytes({
    from: { address: "user@blocked.example.org" }, to: [recipient], subject: "Blocked", text: "No",
  }));
  expect(blocked.status).toBe("blocked");
  await db.insert(inboxAutomationRules).values({
    inboxId, name: "Auto reply", action: "reply", conditions: { subjectContains: "automatic loop test" }, options: { text: "Auto response" },
  });
  const automaticRaw = await composeMimeBytes({
    from: sender, to: [recipient], subject: "Automatic loop test", text: "Auto",
    headers: { "Auto-Submitted": "auto-replied" },
  });
  await receive("auto-loop", automaticRaw);
  const manual = await receive("auto-trigger", await composeMimeBytes({
    from: sender, to: [recipient], subject: "Automatic loop test", text: "Human",
  }));
  for (let job = await claim(MAIL_AUTOMATION_JOB); job; job = await claim(MAIL_AUTOMATION_JOB)) {
    await mail.processAutomation(job);
    await completeBackgroundJob(db, job.id, job.lockToken!);
  }
  const [queued] = await db.select().from(backgroundJobs).where(and(eq(backgroundJobs.jobType, MAIL_SEND_JOB),
    eq(backgroundJobs.status, "pending")));
  expect(queued?.payload.mode).toBe("auto-reply");
  await finishSend(async ({ raw }) => {
    const parsed = await parseMime(raw);
    expect(parsed.headers.find(({ name }) => name.toLowerCase() === "auto-submitted")?.value).toBe("auto-replied");
    return { messageId: "auto-reply-tracking", accepted: [sender.address] };
  });
  expect(await claim(MAIL_SEND_JOB)).toBeNull();
  await db.insert(inboxAccessRules).values({ inboxId, operation: "reply", action: "block", pattern: sender.address });
  await expect(mail.reply(owner, { inboxId, messageId: manual.messageId!, replyAll: true, idempotencyKey: "blocked-reply" }))
    .rejects.toBeInstanceOf(ForbiddenError);
});
