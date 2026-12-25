import { PGlite } from "@electric-sql/pglite";
import { randomBytes } from "node:crypto";
import {
  attachments, backgroundJobs, claimBackgroundJob, completeBackgroundJob, createDbClient, deliveryEvents, domains, failBackgroundJob,
  inboxAccessRules, automations, inboxes, member, messages, organization, outboundAttempts, outboxEvents, providerConnections,
  runMigrations, scheduledMessages, user,
} from "@openagentinbox/db";
import { composeMimeBytes, parseMime } from "@openagentinbox/mail-engine";
import { createOutboundProvider, ProviderError, type OutboundMessage, type OutboundProvider } from "@openagentinbox/providers";
import { ConflictError, ForbiddenError, ValidationError, type ActorContext } from "@openagentinbox/shared";
import { MemoryStreamingStorage } from "@openagentinbox/storage";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { AttachmentService, STORAGE_DELETE_JOB } from "../src/attachment-service";
import { AuthzService } from "../src/authz";
import { DraftService } from "../src/draft-service";
import { MAIL_AUTOMATION_JOB } from "../src/inbound-mail";
import { MessageService } from "../src/message-service";
import { MetricsService } from "../src/metrics-service";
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
    { id: "receive-test", organizationId: "mail-org", driver: "cloudflare", name: "Receiving", capabilities: { receive: true }, encryptedConfig: { encrypted: "fixture" } },
    { id: "send-test", organizationId: "mail-org", driver: "resend", name: "Sending", capabilities: { send: true }, encryptedConfig: { encrypted: "fixture" } },
    { id: "new-sender", organizationId: "mail-org", driver: "ses", name: "Replacement", capabilities: { send: true }, encryptedConfig: { encrypted: "fixture" } },
  ]);
  await db.insert(domains).values({
    id: "mail-domain", organizationId: "mail-org", name: "example.org", status: "verified",
    receiveProviderId: "receive-test", sendProviderId: "send-test",
  });
  await db.insert(inboxes).values({
    id: inboxId, organizationId: "mail-org", email: recipient.address, domainId: "mail-domain",
  });
}, 30_000);

afterAll(async () => client.close());

const receive = (key: string, raw: Uint8Array) => mail.ingest({ organizationId: "mail-org", inboxId, providerConnectionId: "receive-test", providerMessageKey: key, raw });
const claim = (jobType: string) => claimBackgroundJob(db, { jobTypes: [jobType], workerId: "test-worker", leaseMs: 60_000 });
const adapter = (send: OutboundProvider["send"]): OutboundProvider => ({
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
  expect(record?.inboundProviderConnectionId).toBe("receive-test");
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
    id: "mail-second-inbox", organizationId: "mail-org", email: secondRecipient.address, domainId: "mail-domain",
  });
  const otherInbox = await mail.ingest({
    organizationId: "mail-org", inboxId: "mail-second-inbox", providerConnectionId: "receive-test", providerMessageKey: "other-box-reply",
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
  const [stored] = await db.select().from(messages).where(eq(messages.id, first.messageId));
  expect(stored!.rawSize).toBe((await storage.headObject(stored!.rawStorageKey))!.sizeBytes);
  await db.update(messages).set({ rawSize: null }).where(eq(messages.id, first.messageId));
  await finishSend(async (outbound: OutboundMessage) => {
    expect(outbound.bcc).toEqual([secondRecipient.address]);
    expect(await outbound.raw.size).toBe(stored!.rawSize!);
    const wire = await parseMime(outbound.raw.open());
    expect(wire.bcc).toEqual([]);
    expect(wire.text?.trim()).toBe("Hello");
    return { messageId: "outbound-provider-id", accepted: [sender.address], rejected: [secondRecipient.address] };
  });
  const [attempt] = await db.select().from(outboundAttempts).where(eq(outboundAttempts.messageId, first.messageId));
  expect(attempt?.status).toBe("accepted");
  const outcomes = await db.select().from(deliveryEvents).where(eq(deliveryEvents.outboundAttemptId, attempt!.id));
  expect(outcomes.map(({ recipientAddress, status }) => [recipientAddress, status]).sort())
    .toEqual([[secondRecipient.address, "failed"], [sender.address, "accepted"]]);
  await mail.recordDeliveryEvents("mail-org", "send-test", [{
    id: "signed-bounce", messageId: "outbound-provider-id", status: "bounced",
    recipients: [sender.address], occurredAt: new Date(), type: "bounce",
  }]);
  const [bounce] = await db.select().from(deliveryEvents).where(eq(deliveryEvents.providerEventId, "signed-bounce"));
  expect(bounce?.outboundAttemptId).toBe(attempt!.id);
});

test("provider-visible Message-IDs thread incoming replies and are used by replies and forwards", async () => {
  const id = "<assigned@provider.example>";
  const queued = await mail.send(owner, { inboxId, to: [sender], subject: "Provider ID", idempotencyKey: "visible-id" });
  await finishSend(async () => ({ messageId: "tracking-only", messageIdHeader: id, accepted: [sender.address] }));
  const locator = { inboxId, messageId: queued.messageId };
  const original = await mail.getMessage(owner, locator);
  expect(original.messageId).not.toBe(id);
  expect(original.subaddress).toBeNull();
  for (const [key, headers] of [
    ["provider-reply", { inReplyTo: id }], ["provider-refs", { references: [id] }], ["local-reply", { inReplyTo: original.messageId! }],
  ] satisfies [string, { inReplyTo?: string; references?: string[] }][]) {
    const incoming = await receive(key, await composeMimeBytes({
      from: sender, to: [recipient], subject: key, text: "Different subject", ...headers,
    }));
    expect((await mail.getMessage(owner, { inboxId, messageId: incoming.messageId! })).threadId).toBe(original.threadId);
  }
  const reply = await mail.reply(owner, { ...locator, idempotencyKey: "visible-reply", textBody: "Follow-up" });
  const forward = await mail.forward(owner, { ...locator, to: [secondRecipient], idempotencyKey: "visible-forward" });
  const headers: OutboundMessage["headers"][] = [];
  for (const target of [sender, secondRecipient]) {
    await finishSend(async (outbound) => {
      headers.push(outbound.headers);
      return { messageId: "follow-up-" + target.address, accepted: [target.address] };
    });
  }
  expect(headers).toContainEqual({ "In-Reply-To": id, References: id });
  expect(headers).toContainEqual({ References: id });
  for (const { messageId } of [reply, forward]) {
    expect((await mail.getMessage(owner, { inboxId, messageId })).references).toEqual([id]);
  }
});

test("Resend sent callbacks attach RFC IDs before or after submission without marking mail delivered", async () => {
  for (const timing of ["early", "late"]) {
    const id = `<${timing}@resend.example>`;
    const tracking = `resend-${timing}`;
    const queued = await mail.send(owner, { inboxId, to: [sender], subject: tracking, idempotencyKey: tracking });
    const callback = () => mail.recordDeliveryEvents("mail-org", "send-test", [{
      id: tracking, messageId: tracking, rfcMessageId: id, status: "accepted",
      recipients: [sender.address], occurredAt: new Date(), type: "email.sent",
    }]);
    if (timing === "early") await callback();
    await finishSend(async () => ({ messageId: tracking, accepted: [sender.address] }));
    await callback();
    const [row] = await db.select().from(messages).where(eq(messages.id, queued.messageId));
    expect(row).toMatchObject({ status: "sent", deliveredMessageId: id });
    const incoming = await receive(`response-${tracking}`, await composeMimeBytes({
      from: sender, to: [recipient], subject: "Changed subject for " + timing, inReplyTo: id, text: "Reply",
    }));
    expect((await mail.getMessage(owner, { inboxId, messageId: incoming.messageId! })).threadId).toBe(row!.threadId);
  }
});

test("retries only a definitive temporary failure and never retries an ambiguous submission", async () => {
  const queued = await mail.send(owner, { inboxId, to: [sender], subject: "Retry", idempotencyKey: "retry" });
  const first = await finishSend(async () => { throw new ProviderError("temporary", "temporary", "451"); });
  expect(first.retryAt).toBeInstanceOf(Date);
  expect((await mail.getMessage(owner, { inboxId, messageId: queued.messageId })).deliveryIssue).toEqual({ state: "retrying" });
  await db.update(backgroundJobs).set({ runAt: new Date(0) }).where(eq(backgroundJobs.id, queued.jobId));
  const second = await finishSend(async () => { throw new ProviderError("ambiguous", "unknown"); });
  expect(second.retryAt).toBeUndefined();
  expect(await claim(MAIL_SEND_JOB)).toBeNull();
  const attempts = await db.select().from(outboundAttempts).where(eq(outboundAttempts.messageId, queued.messageId))
    .orderBy(outboundAttempts.attemptNumber);
  expect(attempts.map(({ status }) => status)).toEqual(["deferred", "unknown"]);
  expect(await mail.getMessage(owner, { inboxId, messageId: queued.messageId })).not.toHaveProperty("deliveryIssue");
  expect((await mail.getMessage(owner, { inboxId, messageId: queued.messageId })).status).toBe("unknown");
});

test("retries only deferred recipients and keeps earlier acceptance across attempts", async () => {
  const deferred = "deferred@example.org";
  const queued = await mail.send(owner, {
    inboxId, to: [sender, secondRecipient, { address: deferred }], subject: "Partial", idempotencyKey: "partial-retry",
  });
  const first = await finishSend(async () => ({
    messageId: "partial-provider-message", accepted: [sender.address], rejected: [secondRecipient.address, deferred],
    recipientRejections: [
      { recipient: secondRecipient.address, responseCode: 550 },
      { recipient: deferred, responseCode: 451 },
    ],
  }));
  expect(first.retryAt).toBeInstanceOf(Date);
  expect((await mail.getMessage(owner, { inboxId, messageId: queued.messageId })).deliveryIssue).toEqual({ state: "retrying" });
  await db.update(backgroundJobs).set({ runAt: new Date(0) }).where(eq(backgroundJobs.id, queued.jobId));
  const second = await finishSend(async ({ to, cc, bcc }) => {
    expect(to).toEqual([deferred]);
    expect(cc).toEqual([]);
    expect(bcc).toEqual([]);
    return { messageId: "", rejected: [deferred], recipientRejections: [{ recipient: deferred, responseCode: 550 }] };
  });
  expect(second.retryAt).toBeUndefined();
  expect((await mail.getMessage(owner, { inboxId, messageId: queued.messageId })).status).toBe("sent");
  const outcomes = await db.select({ email: deliveryEvents.recipientAddress, status: deliveryEvents.status,
    payload: deliveryEvents.payload }).from(deliveryEvents)
    .innerJoin(outboundAttempts, eq(deliveryEvents.outboundAttemptId, outboundAttempts.id))
    .where(eq(outboundAttempts.messageId, queued.messageId));
  expect(outcomes).toEqual(expect.arrayContaining([
    { email: sender.address, status: "accepted", payload: {} },
    { email: secondRecipient.address, status: "failed", payload: { responseCode: 550 } },
    { email: deferred, status: "deferred", payload: { responseCode: 451 } },
    { email: deferred, status: "failed", payload: { responseCode: 550 } },
  ]));
  expect(outcomes).toHaveLength(4);

  const initialAt = new Date("2026-01-17T01:00:00Z");
  const retryAt = new Date("2026-01-17T02:00:00Z");
  for (const [number, at] of [[1, initialAt], [2, retryAt]] as const) {
    const [attempt] = await db.update(outboundAttempts).set({ createdAt: at }).where(and(
      eq(outboundAttempts.messageId, queued.messageId), eq(outboundAttempts.attemptNumber, number),
    )).returning({ id: outboundAttempts.id });
    await db.update(deliveryEvents).set({ occurredAt: at }).where(eq(deliveryEvents.outboundAttemptId, attempt!.id));
  }
  const metrics = new MetricsService(db, authz);
  const to = "2026-01-17T03:00:00Z";
  expect((await metrics.overview(owner, "mail-org", { from: initialAt.toISOString(), to })).totals).toMatchObject({
    uniqueOutboundMessages: 1, totalRecipients: 3, submissionAttempts: 2, acceptedCount: 1,
    failedCount: 2, deferredCount: 0, unknownCount: 1, deliveryRate: null,
  });
  expect((await metrics.overview(owner, "mail-org", { from: retryAt.toISOString(), to })).totals).toMatchObject({
    uniqueOutboundMessages: 1, totalRecipients: 1, submissionAttempts: 1, acceptedCount: 0,
    failedCount: 1, deferredCount: 0, unknownCount: 0, deliveryRate: null,
  });
});

test("a late retry result cannot reopen a completed recovery job", async () => {
  const queued = await mail.send(owner, {
    inboxId, to: [sender, secondRecipient], subject: "Late partial retry", idempotencyKey: "late-partial-retry",
  });
  const rejection = { recipient: secondRecipient.address, responseCode: 451 };
  const partial = await finishSend(async () => ({
    messageId: "late-partial-provider-id", accepted: [sender.address],
    rejected: [secondRecipient.address], recipientRejections: [rejection],
  }));
  expect(partial.retryAt).toBeInstanceOf(Date);
  await db.update(backgroundJobs).set({ runAt: new Date(0) }).where(eq(backgroundJobs.id, queued.jobId));
  const initial = await claim(MAIL_SEND_JOB);
  if (!initial?.lockToken) throw new Error("Expected retry claim");
  const began = Promise.withResolvers<void>();
  const respond = Promise.withResolvers<void>();
  const running = mail.processSend(initial, () => adapter(async ({ to }) => {
    began.resolve();
    expect(to).toEqual([secondRecipient.address]);
    await respond.promise;
    return { messageId: "", rejected: [secondRecipient.address], recipientRejections: [rejection] };
  }));
  try {
    await began.promise;
    await db.update(backgroundJobs).set({ leaseExpiresAt: new Date(0) }).where(eq(backgroundJobs.id, queued.jobId));
    const next = await claim(MAIL_SEND_JOB);
    if (!next?.lockToken) throw new Error("Expected recovery claim");
    await mail.processSend(next, () => { throw new Error("Recovery attempted duplicate submission"); });
    await completeBackgroundJob(db, next.id, next.lockToken);
  } finally {
    respond.resolve();
    expect(await running).toEqual({});
  }
  expect(await claim(MAIL_SEND_JOB)).toBeNull();
  expect((await mail.getMessage(owner, { inboxId, messageId: queued.messageId })).status).toBe("sent");
  const attempts = await db.select().from(outboundAttempts).where(eq(outboundAttempts.messageId, queued.messageId))
    .orderBy(outboundAttempts.attemptNumber);
  expect(attempts).toMatchObject([
    { status: "accepted", recipientAddresses: [sender.address, secondRecipient.address] },
    { status: "failed", recipientAddresses: [secondRecipient.address] },
  ]);
  const events = await db.select({ email: deliveryEvents.recipientAddress }).from(deliveryEvents)
    .where(eq(deliveryEvents.outboundAttemptId, attempts[1]!.id));
  expect([...new Set(events.map(({ email }) => email))]).toEqual([secondRecipient.address]);
});

test("reconciles deferred recipients when the last retry lease expires before submission", async () => {
  const queued = await mail.send(owner, {
    inboxId, to: [sender, secondRecipient], subject: "Exhausted partial retry", idempotencyKey: "exhausted-partial-retry",
  });
  await db.update(backgroundJobs).set({ maxAttempts: 2 }).where(eq(backgroundJobs.id, queued.jobId));
  const first = await finishSend(async () => ({
    messageId: "exhausted-partial-provider-id", accepted: [sender.address], rejected: [secondRecipient.address],
    recipientRejections: [{ recipient: secondRecipient.address, responseCode: 451 }],
  }));
  expect(first.retryAt).toBeInstanceOf(Date);
  await db.update(backgroundJobs).set({ runAt: new Date(0) }).where(eq(backgroundJobs.id, queued.jobId));
  expect(await claim(MAIL_SEND_JOB)).toMatchObject({ id: queued.jobId, attempts: 2 });
  await db.update(backgroundJobs).set({ leaseExpiresAt: new Date(0) }).where(eq(backgroundJobs.id, queued.jobId));
  expect(await claim(MAIL_SEND_JOB)).toBeNull();
  await mail.reconcileExhaustedSends();
  expect((await mail.getMessage(owner, { inboxId, messageId: queued.messageId })).status).toBe("sent");
  const outcomes = await db.select({ email: deliveryEvents.recipientAddress, status: deliveryEvents.status }).from(deliveryEvents)
    .innerJoin(outboundAttempts, eq(deliveryEvents.outboundAttemptId, outboundAttempts.id))
    .where(and(eq(outboundAttempts.messageId, queued.messageId), eq(deliveryEvents.providerEventType, "local.retry-abandoned")));
  expect(outcomes).toEqual([{ email: secondRecipient.address, status: "failed" }]);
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
    await mail.recordDeliveryEvents("mail-org", "send-test", [callback, callback]);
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
  const published = await db.select().from(outboxEvents).where(eq(outboxEvents.eventType, "message.delivered"));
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

test("rejects sends when a verified domain has no available sending capability", async () => {
  await db.insert(domains).values({
    id: "unsent-domain", organizationId: "mail-org", name: "unsent.example.org", status: "verified",
  });
  await db.insert(inboxes).values({
    id: "unsent-inbox", organizationId: "mail-org", domainId: "unsent-domain", email: "box@unsent.example.org",
  });
  const send = () => mail.send(owner, {
    inboxId: "unsent-inbox", idempotencyKey: "unavailable", to: [sender], subject: "Cannot send",
  });
  await expect(send()).rejects.toThrow("The inbox's domain has no sending provider");
  await db.update(domains).set({ sendProviderId: "receive-test" }).where(eq(domains.id, "unsent-domain"));
  await expect(send()).rejects.toThrow("The inbox's domain has no sending provider");
});

test("sends the scheduled snapshot through the domain's current provider after edits and relinking", async () => {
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
  await db.update(domains).set({ sendProviderId: "new-sender" }).where(eq(domains.id, "mail-domain"));
  await finishSend(async ({ raw }) => {
    expect((await parseMime(raw.open())).text?.trim()).toBe("Immutable original");
    return { messageId: "scheduled-delivery-id", accepted: [sender.address] };
  });
  expect((await drafts.listScheduled(owner, { inboxId })).items.find(({ id }) => id === receipt.scheduledId)?.status).toBe("sent");
  const [attempt] = await db.select().from(outboundAttempts).where(eq(outboundAttempts.messageId, receipt.messageId));
  expect(attempt?.providerConnectionId).toBe("new-sender");
  await db.update(domains).set({ sendProviderId: "send-test" }).where(eq(domains.id, "mail-domain"));
});

test("forwards HTML-only mail with a sanitized body and records reconstructed MIME provenance", async () => {
  const received = await mail.ingest({
    organizationId: "mail-org", inboxId, providerConnectionId: "receive-test", providerMessageKey: "html-only", originalRaw: false,
    raw: await composeMimeBytes({
      from: sender, to: [recipient], subject: "HTML original",
      html: '<p>Keep this content</p><script>removeMe()</script><img src="https://third-party.example.org">',
    }),
  });
  const source = await mail.getMessage(owner, { inboxId, messageId: received.messageId! });
  expect(source.rawIsOriginal).toBe(false);
  await mail.forward(owner, { inboxId, messageId: source.id, to: [secondRecipient], idempotencyKey: "forward-html" });
  await finishSend(async ({ raw }) => {
    const forwarded = await parseMime(raw.open());
    expect(forwarded.html).toContain("Keep this content");
    expect(forwarded.html).not.toMatch(/removeMe|third-party/);
    return { messageId: "forward-provider-id", accepted: [secondRecipient.address] };
  });
});

test("limits distinct envelope recipients across To, CC and BCC before queueing", async () => {
  const to = Array.from({ length: 49 }, (_, i) => ({ address: `user${i}@example.org` }));
  const input = { inboxId, to, cc: [sender], idempotencyKey: "recipient-limit" };
  const count = await db.$count(messages);
  await expect(mail.send(owner, { ...input, bcc: [secondRecipient] })).rejects.toBeInstanceOf(ValidationError);
  expect(await db.$count(messages)).toBe(count);
  await mail.send(owner, { ...input, bcc: [{ address: sender.address.toUpperCase() }] });
  let submitted: string[] = [];
  await finishSend(async ({ to, cc = [], bcc = [] }) => {
    submitted = [...to, ...cc, ...bcc];
    return { messageId: "limit-accepted", accepted: submitted };
  });
  expect(submitted).toHaveLength(50);
});

test("only retries ambiguous Resend errors on the original connection, even after a later connection failure", async () => {
  const resend = createOutboundProvider("resend", { apiKey: "test" }, {
    fetch: async () => { throw new DOMException("timeout", "TimeoutError"); },
  });
  for (const kind of ["timeout", "unreachable", "rejected", "rotated", "legacy"] as const) {
    const receipt = await mail.send(owner, { inboxId, to: [sender], idempotencyKey: "move-" + kind });
    const due = () => db.update(backgroundJobs).set({ runAt: new Date(0) }).where(eq(backgroundJobs.id, receipt.jobId));
    const connectionFailure = createOutboundProvider("resend", { apiKey: "test" }, {
      fetch: async () => { throw Object.assign(new Error(), { code: "ECONNREFUSED" }); },
    });
    const rejected = createOutboundProvider("resend", { apiKey: "test" }, {
      fetch: async () => Response.json({ name: "rate_limit_exceeded" }, { status: 429 }),
    });
    const initial = kind === "unreachable" ? connectionFailure : kind === "rejected" ? rejected : resend;
    expect((await finishSend(initial.send)).retryAt).toBeInstanceOf(Date);
    // An old worker can still finish its in-flight request after the schema upgrade.
    if (kind === "legacy") await db.update(outboundAttempts).set({ retryConfigHash: null })
      .where(eq(outboundAttempts.messageId, receipt.messageId));
    if (kind === "timeout") {
      await due();
      expect((await finishSend(connectionFailure.send)).retryAt).toBeInstanceOf(Date);
    }
    await due();
    if (kind === "rotated") await db.update(providerConnections).set({ encryptedConfig: { encrypted: "changed" } })
      .where(eq(providerConnections.id, "send-test"));
    else await db.update(domains).set({ sendProviderId: "new-sender" }).where(eq(domains.id, "mail-domain"));
    let calls = 0;
    try {
      await finishSend(async () => {
        calls++;
        return { messageId: "replacement-" + kind, accepted: [sender.address] };
      });
    } finally {
      await db.update(domains).set({ sendProviderId: "send-test" }).where(eq(domains.id, "mail-domain"));
      await db.update(providerConnections).set({ encryptedConfig: { encrypted: "fixture" } }).where(eq(providerConnections.id, "send-test"));
    }
    const safe = kind === "unreachable" || kind === "rejected";
    expect(calls).toBe(safe ? 1 : 0);
    expect((await mail.getMessage(owner, { inboxId, messageId: receipt.messageId })).status).toBe(safe ? "sent" : "unknown");
    const attempts = await db.select().from(outboundAttempts).where(eq(outboundAttempts.messageId, receipt.messageId))
      .orderBy(outboundAttempts.attemptNumber);
    const last = attempts.at(-1)!;
    expect(last.providerConnectionId).toBe(safe ? "new-sender" : "send-test");
    if (!safe) expect(await db.select().from(deliveryEvents).where(eq(deliveryEvents.outboundAttemptId, last.id)))
      .toContainEqual(expect.objectContaining({ status: "unknown", recipientAddress: sender.address }));
  }
});

for (const driver of ["resend", "cloudflare", "ses"] as const) {
  test(`structured ${driver} mail skips missing legacy MIME with no stored size`, async () => {
    const queued = await mail.send(owner, { inboxId, to: [sender], textBody: "Hello", idempotencyKey: "legacy-" + driver });
    const [row] = await db.update(messages).set({ rawSize: null }).where(eq(messages.id, queued.messageId)).returning();
    await storage.delete(row!.rawStorageKey);
    const provider = createOutboundProvider(driver, {
      apiKey: "test", accountId: "test", apiToken: "test", format: "formatted",
      region: "us-east-1", accessKeyId: "fixture", secretAccessKey: "fixture",
    }, {
      fetch: async () => Response.json({ id: "legacy-resend", success: true,
        result: { message_id: "legacy-cloudflare", queued: [sender.address] } }),
      requestHandler: { handle: async () => ({
        response: { statusCode: 200, headers: {}, body: Buffer.from('{"MessageId":"legacy-ses"}') },
      }) },
    });
    const head = spyOn(storage, "headObject");
    try {
      await finishSend(provider.send);
      expect(head).not.toHaveBeenCalled();
      expect((await mail.getMessage(owner, { inboxId, messageId: queued.messageId })).status).toBe("sent");
    } finally {
      head.mockRestore();
    }
  });
}

test("legacy MIME size lookup retries a storage outage and fails permanently for a missing object", async () => {
  const queued = await mail.send(owner, { inboxId, to: [sender], idempotencyKey: "legacy-raw-size" });
  const [row] = await db.update(messages).set({ rawSize: null }).where(eq(messages.id, queued.messageId)).returning();
  await storage.delete(row!.rawStorageKey);
  let calls = 0;
  const submit = async ({ raw }: OutboundMessage) => {
    await raw.size;
    calls++;
    return { messageId: "unexpected" };
  };
  const head = spyOn(storage, "headObject").mockRejectedValueOnce(new Error("unavailable"));
  try {
    expect((await finishSend(submit)).retryAt).toBeInstanceOf(Date);
  } finally {
    head.mockRestore();
  }
  await db.update(backgroundJobs).set({ runAt: new Date(0) }).where(eq(backgroundJobs.id, queued.jobId));
  expect((await finishSend(submit)).retryAt).toBeUndefined();
  expect(calls).toBe(0);
  const attempts = await db.select().from(outboundAttempts).where(eq(outboundAttempts.messageId, queued.messageId))
    .orderBy(outboundAttempts.attemptNumber);
  expect(attempts[0]).toMatchObject({ status: "deferred", responseCode: "storage_unavailable", retryConfigHash: null });
  expect(attempts[1]).toMatchObject({ status: "failed", retryConfigHash: null });
});

test("an attachment read failure on retry preserves Resend ambiguity through exhaustion", async () => {
  const draft = await drafts.create(owner, { inboxId });
  await parts.uploadDraft(owner, { inboxId, draftId: draft.id, filename: "file.bin", contentType: "application/octet-stream" },
    new Blob(["abc"]).stream());
  const queued = await mail.send(owner, { inboxId, draftId: draft.id, to: [sender], idempotencyKey: "storage-retry" });
  await db.update(backgroundJobs).set({ maxAttempts: 3 }).where(eq(backgroundJobs.id, queued.jobId));
  const due = () => db.update(backgroundJobs).set({ runAt: new Date(0) }).where(eq(backgroundJobs.id, queued.jobId));
  const resend = createOutboundProvider("resend", { apiKey: "test" }, {
    fetch: async (_, init) => {
      await new Response(init!.body).arrayBuffer();
      throw new DOMException("timeout", "TimeoutError");
    },
  });
  expect((await finishSend(resend.send)).retryAt).toBeInstanceOf(Date);
  const head = spyOn(storage, "headObject");
  const download = spyOn(storage, "download").mockImplementation(async () => { throw new Error("storage offline"); });
  try {
    await due();
    expect((await finishSend(resend.send)).retryAt).toBeInstanceOf(Date);
    await due();
    expect((await finishSend(resend.send)).retryAt).toBeUndefined();
    expect(head).not.toHaveBeenCalled();
    expect(download).toHaveBeenCalledTimes(2);
    expect(download.mock.calls.every(([key]) => key.includes("/attachment/"))).toBe(true);
  } finally {
    download.mockRestore();
    head.mockRestore();
  }
  const attempts = await db.select().from(outboundAttempts).where(eq(outboundAttempts.messageId, queued.messageId))
    .orderBy(outboundAttempts.attemptNumber);
  expect(attempts[0]!.retryConfigHash).toBeTruthy();
  expect(attempts.map(a => a.retryConfigHash)).toEqual(Array(3).fill(attempts[0]!.retryConfigHash));
  expect(attempts.map(a => [a.status, a.responseCode])).toEqual([
    ["deferred", "timeout"], ["deferred", "storage_unavailable"], ["unknown", "storage_unavailable"],
  ]);
  expect((await mail.getMessage(owner, { inboxId, messageId: queued.messageId })).status).toBe("unknown");
});

test("Resend retries expire 23 hours after the first ambiguous submission, even with a recent retry", async () => {
  const receipt = await mail.send(owner, { inboxId, to: [sender], idempotencyKey: "expired-timeout" });
  const resend = createOutboundProvider("resend", { apiKey: "test" }, {
    fetch: async () => { throw new DOMException("timeout", "TimeoutError"); },
  });
  for (let i = 0; i < 2; i++) {
    expect((await finishSend(resend.send)).retryAt).toBeInstanceOf(Date);
    await db.update(backgroundJobs).set({ runAt: new Date(0) }).where(eq(backgroundJobs.id, receipt.jobId));
  }
  await db.update(outboundAttempts).set({ createdAt: sql`now() - interval '23 hours'` })
    .where(and(eq(outboundAttempts.messageId, receipt.messageId), eq(outboundAttempts.attemptNumber, 1)));
  let calls = 0;
  await finishSend(async () => {
    calls++;
    return { messageId: "expired", accepted: [sender.address] };
  });
  expect(calls).toBe(0);
  expect((await mail.getMessage(owner, { inboxId, messageId: receipt.messageId })).status).toBe("unknown");
});

test("an exhausted idempotent send remains unknown without confirmation", async () => {
  const queued = await mail.send(owner, { inboxId, to: [sender], idempotencyKey: "exhausted-timeout" });
  await db.update(backgroundJobs).set({ maxAttempts: 1 }).where(eq(backgroundJobs.id, queued.jobId));
  const resend = createOutboundProvider("resend", { apiKey: "test" }, { fetch: async () => Response.json({}) });
  expect((await finishSend(resend.send)).retryAt).toBeUndefined();
  expect((await mail.getMessage(owner, { inboxId, messageId: queued.messageId })).status).toBe("unknown");
});

test("scheduled ambiguous submissions retain the unknown outcome", async () => {
  const draft = await drafts.create(owner, { inboxId, recipients: [{ kind: "to", email: sender.address }] });
  const receipt = await drafts.schedule(owner, {
    inboxId, draftId: draft.id, revision: draft.revision, idempotencyKey: "ambiguous-schedule",
    scheduledAt: new Date(Date.now() + 60_000),
  });
  await db.update(backgroundJobs).set({ runAt: new Date(0) }).where(eq(backgroundJobs.id, receipt.jobId));
  await finishSend(async () => { throw new ProviderError("timeout", "unknown"); });
  expect((await drafts.listScheduled(owner, { inboxId })).items.find(({ id }) => id === receipt.scheduledId)?.status).toBe("unknown");
});

test("synchronous delivery and outbox writes commit with submission and deduplicate a later callback", async () => {
  const event = { id: "sync-delivered", messageId: "sync-response", status: "delivered" as const,
    recipients: [sender.address], occurredAt: new Date(), type: "delivery" };
  const queued = await mail.send(owner, { inboxId, to: [sender], idempotencyKey: "sync" });
  await finishSend(async () => ({ messageId: event.messageId, accepted: event.recipients, events: [event] }));
  await mail.recordDeliveryEvents("mail-org", "send-test", [event]);
  const rows = await db.execute(sql`
    select a.xmin = e.xmin and e.xmin = o.xmin as atomic
    from outbound_attempts a join delivery_events e on e.outbound_attempt_id = a.id
    join outbox_events o on o.metadata->'deliveryEventIds' ? e.id
    where a.message_id = ${queued.messageId} and e.provider_event_id = ${event.id}
  `);
  expect(rows.rows).toEqual([{ atomic: true }]);
});

test("inbound series follow ingestion time while preserving the original MIME Date", async () => {
  const incoming = await receive("stale-date", Buffer.from("From: old@example.org\r\nDate: Tue, 01 Jan 2019 12:00:00 GMT\r\n\r\nOld"));
  const [stored] = await db.update(messages).set({ createdAt: new Date("2026-02-09T03:00:00Z") })
    .where(eq(messages.id, incoming.messageId!)).returning();
  expect(stored!.messageAt.getUTCFullYear()).toBe(2019);
  const overview = await new MetricsService(db, authz).overview(owner, "mail-org", {
    from: "2026-02-09T00:00:00Z", to: "2026-02-10T00:00:00Z",
  });
  expect(overview.totals.inboundCount).toBe(1);
  expect(overview.series[3]?.totals.inboundCount).toBe(1);
});

for (const size of [4096, 102400]) {
  test(`ingests and threads ${size}-byte incoming identifiers in both directions`, async () => {
    const id = `<${randomBytes(size).toString("base64url").slice(0, size)}@example.org>`;
    const row = async (key: string, header: string) => {
      const result = await receive(key + size, Buffer.from(`From: sender@example.org\r\n${header}: ${id}\r\n\r\nBody`));
      const [stored] = await db.select().from(messages).where(eq(messages.id, result.messageId!));
      return stored!;
    };
    const child = await row("long-ref", "References");
    const parent = await row("long-id", "Message-ID");
    const reply = await row("long-reply", "In-Reply-To");
    expect(child.references).toEqual([id]);
    expect(parent.messageId).toBe(id);
    expect(reply.inReplyTo).toBe(id);
    expect(child.threadId).toBe(parent.threadId);
    expect(reply.threadId).toBe(parent.threadId);
  });
}

test("threads a late parent via References alone", async () => {
  const id = "<late-parent@example.org>";
  const child = await receive("early-child", await composeMimeBytes({ from: sender, to: [recipient], references: [id], subject: "child" }));
  const parent = await receive("late-parent", await composeMimeBytes({ from: sender, to: [recipient], messageId: id, subject: "parent" }));
  const thread = async (messageId: string) => (await mail.getMessage(owner, { inboxId, messageId })).threadId;
  expect(await thread(parent.messageId!)).toBe(await thread(child.messageId!));
});

test("one durable cleanup job covers every staged object until its owning commit", async () => {
  const draft = await drafts.create(owner, { inboxId, recipients: [{ kind: "to", email: sender.address }] });
  const upload = storage.upload.bind(storage);
  const jobs = new Set<string>();
  const keys: string[] = [];
  const spy = spyOn(storage, "upload").mockImplementation(async (key, body, options) => {
    const [cleanup] = await db.select().from(backgroundJobs).where(and(eq(backgroundJobs.jobType, STORAGE_DELETE_JOB),
      sql`${backgroundJobs.payload}->'keys' ? ${key}`));
    expect(cleanup?.organizationId).toBeNull();
    expect(cleanup!.runAt.getTime() - cleanup!.createdAt.getTime()).toBe(86_400_000);
    jobs.add(cleanup!.id);
    keys.push(key);
    return upload(key, body, options);
  });
  try {
    const file = await parts.uploadDraft(owner, { inboxId, draftId: draft.id, filename: "file.txt", contentType: "text/plain" },
      new Blob(["test"]).stream());
    await drafts.send(owner, { inboxId, draftId: draft.id, revision: file.revision, idempotencyKey: "staged" });
    await finishSend(async () => ({ messageId: "staged", accepted: [sender.address] }));
    await receive("staged", await composeMimeBytes({ from: sender, to: [recipient], subject: "staged",
      attachments: [{ filename: "a.txt", contentType: "text/plain", content: Buffer.from("file") }] }));
  } finally {
    spy.mockRestore();
  }
  expect(keys).toHaveLength(5);
  expect(jobs.size).toBe(3);
  for (const id of jobs) expect(await db.$count(backgroundJobs, eq(backgroundJobs.id, id))).toBe(0);

  const stageKey = "mail/mail-org/mail-inbox/automation-staging/owned.eml";
  await upload(stageKey, new Blob(["job input"]).stream());
  await db.insert(backgroundJobs).values({ organizationId: "mail-org", jobType: "mail.decide", payload: { stageKey } });
  const orphan = "mail/mail-org/mail-inbox/raw/orphan.eml";
  await upload(orphan, new Blob(["orphan"]).stream());
  const [cleanup] = await db.insert(backgroundJobs).values({
    jobType: STORAGE_DELETE_JOB, payload: { organizationId: "mail-org", keys: [...keys, stageKey, orphan] },
  }).returning();
  await parts.processStorageDelete(cleanup!);
  expect(await storage.headObject(orphan)).toBeNull();
  for (const key of [...keys, stageKey]) expect(await storage.headObject(key)).not.toBeNull();
});

test("a cleanup claim fences a delayed draft commit, even when cleanup is requeued", async () => {
  const draft = await drafts.create(owner, { inboxId });
  const upload = storage.upload.bind(storage);
  const spy = spyOn(storage, "upload").mockImplementation(async (key, body, options) => {
    const stored = await upload(key, body, options);
    await db.update(backgroundJobs).set({ runAt: new Date(0) }).where(sql`${backgroundJobs.payload}->'keys' ? ${key}`);
    const cleanup = await claim(STORAGE_DELETE_JOB);
    if (cleanup?.lockToken) {
      await parts.processStorageDelete(cleanup);
      await failBackgroundJob(db, cleanup.id, cleanup.lockToken, { safeError: "interrupted", retryAt: new Date() });
    }
    return stored;
  });
  try {
    await expect(parts.uploadDraft(owner, { inboxId, draftId: draft.id, filename: "file.txt", contentType: "text/plain" },
      new Blob(["test"]).stream())).rejects.toThrow();
    expect(await db.$count(attachments, eq(attachments.draftId, draft.id))).toBe(0);
  } finally {
    spy.mockRestore();
  }
});

test("a late extraction cannot overwrite a final lease failure", async () => {
  const incoming = await receive("late-extract", await composeMimeBytes({
    from: sender, to: [recipient], subject: "extract",
    attachments: [{ filename: "text.txt", contentType: "text/plain", content: Buffer.from("text") }],
  }));
  const [part] = await db.select().from(attachments).where(eq(attachments.messageId, incoming.messageId!));
  const [job] = await db.select().from(backgroundJobs).where(eq(backgroundJobs.idempotencyKey, part!.id));
  const download = storage.download.bind(storage);
  const spy = spyOn(storage, "download").mockImplementationOnce(async key => {
    await db.update(attachments).set({ extractionStatus: "failed" }).where(eq(attachments.id, part!.id));
    return download(key);
  });
  try {
    await parts.processExtraction(job!);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await db.select().from(attachments).where(eq(attachments.id, part!.id)))
      .toMatchObject([{ extractionStatus: "failed", extractedText: null }]);
  } finally {
    spy.mockRestore();
  }
});

test("enforces receive/reply rules and suppresses auto-reply loops", async () => {
  await db.insert(inboxAccessRules).values({ inboxId, operation: "receive", action: "block", pattern: "@blocked.example.org" });
  const blocked = await receive("blocked-message", await composeMimeBytes({
    from: { address: "user@blocked.example.org" }, to: [recipient], subject: "Blocked", text: "No",
  }));
  expect(blocked.status).toBe("blocked");
  await db.insert(automations).values({
    organizationId: "mail-org", position: 0, inboxIds: [inboxId], name: "Auto reply",
    trigger: { match: "conditions", root: { type: "group", combinator: "and", children: [
      { type: "condition", field: "subject", operator: "contains", value: "automatic loop test" },
    ] } }, actions: [{ id: "a", type: "autoReply", text: "Auto response" }],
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
    const parsed = await parseMime(raw.open());
    expect(parsed.headers.find(({ name }) => name.toLowerCase() === "auto-submitted")?.value).toBe("auto-replied");
    return { messageId: "auto-reply-tracking", accepted: [sender.address] };
  });
  expect(await claim(MAIL_SEND_JOB)).toBeNull();
  await db.insert(inboxAccessRules).values({ inboxId, operation: "reply", action: "block", pattern: sender.address });
  await expect(mail.reply(owner, { inboxId, messageId: manual.messageId!, replyAll: true, idempotencyKey: "blocked-reply" }))
    .rejects.toBeInstanceOf(ForbiddenError);
});

test("auto-replies and auto-forwards record a terminal failure on a receive-only domain", async () => {
  await db.update(domains).set({ sendProviderId: null }).where(eq(domains.id, "mail-domain"));
  await db.insert(automations).values({
    id: "missing", position: 1, organizationId: "mail-org", inboxIds: [inboxId], name: "Missing sender",
    trigger: { match: "conditions", root: { type: "group", combinator: "and", children: [
      { type: "condition", field: "subject", operator: "equals", value: "No sender" },
    ] } }, actions: [{ id: "a", type: "autoReply", text: "Reply" }, { id: "b", type: "forward", to: [secondRecipient.address] }],
  });
  const incoming = await receive("missing-sender", await composeMimeBytes({
    from: { address: "automation@example.org" }, to: [recipient], subject: "No sender", text: "Message",
  }));
  const job = await claim(MAIL_AUTOMATION_JOB);
  expect(job?.payload.messageId).toBe(incoming.messageId!);
  if (!job?.lockToken) throw new Error("Expected a claimed automation job");
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await mail.processAutomation(job);
    expect(await completeBackgroundJob(db, job.id, job.lockToken)).toBe(false);
    const [stored] = await db.select().from(backgroundJobs).where(eq(backgroundJobs.id, job.id));
    expect(stored).toMatchObject({ status: "failed", attempts: 1, lastError: "no_send_provider", lockToken: null });
    const second = await claim(MAIL_AUTOMATION_JOB);
    await mail.processAutomation(second!);
    expect(await claim(MAIL_AUTOMATION_JOB)).toBeNull();
    expect(warn.mock.calls.map(([entry]) => JSON.parse(String(entry))).sort((a,b) => a.actionId.localeCompare(b.actionId))).toEqual([
      { event: "automation_send_failed", reason: "no_send_provider", inboxId, automationId: "missing", actionId: "a" },
      { event: "automation_send_failed", reason: "no_send_provider", inboxId, automationId: "missing", actionId: "b" },
    ]);
  } finally {
    warn.mockRestore();
    await db.update(domains).set({ sendProviderId: "send-test" }).where(eq(domains.id, "mail-domain"));
  }
});
