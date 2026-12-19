import { PGlite } from "@electric-sql/pglite";
import {
  backgroundJobs, claimBackgroundJob, completeBackgroundJob, createDbClient, deliveryEvents, domains, inboxes, member,
  failBackgroundJob, messages, organization, outboundAttempts, providerConnections, runMigrations, user,
} from "@openagentinbox/db";
import { composeMimeBytes } from "@openagentinbox/mail-engine";
import { createOutboundProvider } from "@openagentinbox/providers";
import { ForbiddenError, ValidationError, type ActorContext } from "@openagentinbox/shared";
import { MemoryStreamingStorage } from "@openagentinbox/storage";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { AuthzService } from "../src/authz";
import { MailDeliveryTest } from "../src/delivery-test";
import { MessageService } from "../src/message-service";
import { MAIL_SEND_JOB } from "../src/outbound-mail";

const client = createDbClient({ pglite: new PGlite() });
const { db } = client;
const orgId = "delivery-test-org";
const inboxId = "delivery-test-inbox";
const address = "test@example.org";
const owner: ActorContext = { credential: "session", userId: "delivery-test-owner", scopes: [] };
const authz = new AuthzService(db, {
  verifySession: async () => null, verifyApiKey: async () => null, verifyOAuthToken: async () => null,
});
const mail = new MessageService(db, authz, new MemoryStreamingStorage());
const tests = new MailDeliveryTest(db, authz, mail);

beforeAll(async () => {
  await runMigrations(db);
  await db.insert(user).values({ id: owner.userId!, name: "Owner", email: "owner@example.org" });
  await db.insert(organization).values([
    { id: orgId, name: "Mail Tenant", slug: "delivery-test-org" },
    { id: "other-tenant", name: "Other Tenant", slug: "other-tenant" },
  ]);
  await db.insert(member).values([
    { id: "test-owner", organizationId: orgId, userId: owner.userId!, role: "owner" },
    { id: "other-owner", organizationId: "other-tenant", userId: owner.userId!, role: "owner" },
  ]);
  await db.insert(providerConnections).values({
    id: "test-connection", organizationId: orgId, driver: "resend", name: "Resend",
    capabilities: { receive: true, send: true, deliveryEvents: true }, encryptedConfig: { encrypted: "fixture" },
  });
  await db.insert(domains).values({
    id: "test-domain", organizationId: orgId, name: "example.org", status: "verified",
    sendProviderId: "test-connection", receiveProviderId: "test-connection",
  });
  await db.insert(inboxes).values({ id: inboxId, organizationId: orgId, domainId: "test-domain", email: address });
}, 30_000);

afterAll(() => client.close());

test("queues a loopback and reads acceptance, final delivery, and exact inbound matches", async () => {
  const result = await tests.start(owner, orgId, { inboxId });
  const { token } = result;
  expect(result).toEqual({ token: expect.stringMatching(/^[A-Z2-7]{10}$/), to: address, mode: "loopback" });
  const subject = `OpenAgentInbox delivery test ${token}`;
  const [row] = await db.select().from(messages).where(eq(messages.subject, subject));
  const [job] = await db.select().from(backgroundJobs).where(eq(backgroundJobs.jobType, MAIL_SEND_JOB));
  expect(row?.textBody?.trim()).toBe(subject);
  expect(job?.idempotencyKey).toEndWith(`:delivery-test:${token}`);

  const query = { inboxId, token };
  expect(await tests.status(owner, orgId, query)).toEqual({ sent: "queued", received: false, receivedAt: null });
  await expect(tests.status(owner, "other-tenant", query)).rejects.toBeInstanceOf(ForbiddenError);
  await expect(tests.start(owner, "other-tenant", { inboxId })).rejects.toBeInstanceOf(ForbiddenError);

  const claimed = await claimBackgroundJob(db, { jobTypes: [MAIL_SEND_JOB], workerId: "delivery-test", leaseMs: 60_000 });
  if (!claimed?.lockToken) throw new Error("No queued delivery test");
  await mail.processSend(claimed, () => ({
    testConnection: async () => {},
    send: async () => ({ messageId: "test-provider-message", accepted: [address], rejected: [] }),
  }));
  await completeBackgroundJob(db, claimed.id, claimed.lockToken);
  expect((await tests.status(owner, orgId, query)).sent).toBe("accepted");

  const [attempt] = await db.select().from(outboundAttempts).where(eq(outboundAttempts.messageId, row!.id));
  const record = (status: "delivered" | "bounced" | "failed" | "unknown", occurredAt: Date) => db.insert(deliveryEvents).values({
    outboundAttemptId: attempt!.id, providerConnectionId: "test-connection", providerEventId: `test-${status}`,
    recipientAddress: address, status, occurredAt,
  });
  const at = Date.now() + 1000;
  await record("unknown", new Date(at));
  expect((await tests.status(owner, orgId, query)).sent).toBe("unknown");
  await record("failed", new Date(at + 1000));
  expect((await tests.status(owner, orgId, query)).sent).toBe("failed");
  await record("delivered", new Date(at + 2000));
  expect((await tests.status(owner, orgId, query)).sent).toBe("delivered");

  const ingest = async (incomingSubject: string) => mail.ingest({
    inboxId, organizationId: orgId, providerConnectionId: "test-connection", providerMessageKey: incomingSubject,
    raw: await composeMimeBytes({ from: { address }, to: [{ address }], subject: incomingSubject, text: "Test body" }),
  });
  await ingest(`Re: ${subject}`);
  expect((await tests.status(owner, orgId, query)).received).toBe(false);
  await ingest(subject);
  await record("bounced", new Date(at + 3000));
  const status = await tests.status(owner, orgId, query);
  expect(status).toMatchObject({ sent: "bounced", received: true });
  expect(new Date(status.receivedAt!).toISOString()).toBe(status.receivedAt!);
});

test("delivery test and detail signal retrying on Cloudflare setup delay and throttling until acceptance", async () => {
  const { token } = await tests.start(owner, orgId, { inboxId, to: "other@example.net" });
  const status = () => tests.status(owner, orgId, { inboxId, token });
  const claim = () => claimBackgroundJob(db, { jobTypes: [MAIL_SEND_JOB], workerId: "retry", leaseMs: 60_000 });
  for (const [http, code] of [[409, 10206], [429, 10004], [500, 10002], [503, 10100]] as const) {
    const job = await claim();
    if (!job?.lockToken) throw new Error("Expected queued delivery test");
    const result = await mail.processSend(job, () => createOutboundProvider("cloudflare", { accountId: "acct", apiToken: "token" }, {
      fetch: async () => Response.json({ success: false, errors: [{ code }] }, { status: http }),
    }));
    expect(result.retryAt).toBeInstanceOf(Date);
    await failBackgroundJob(db, job.id, job.lockToken, { retryAt: new Date(0), safeError: "Temporary submission failure" });
    const delivery = await status();
    const detail = await mail.getMessage(owner, { inboxId, messageId: String(job.payload.messageId) });
    expect(delivery).toMatchObject({ sent: "queued", deliveryIssue: { state: "retrying" } });
    expect(detail).toMatchObject({ status: "queued", deliveryIssue: { state: "retrying" } });
    expect(delivery).not.toHaveProperty("responseCode");
    expect(detail).not.toHaveProperty("responseCode");
  }
  const retry = await claim();
  if (!retry?.lockToken) throw new Error("Expected retry");
  await mail.processSend(retry, () => ({
    testConnection: async () => {},
    send: async () => {
      expect(await status()).toMatchObject({ sent: "queued", deliveryIssue: { state: "retrying" } });
      return { messageId: "retry-accepted", accepted: ["other@example.net"], rejected: [] };
    },
  }));
  await completeBackgroundJob(db, retry.id, retry.lockToken);
  expect(await status()).toEqual({ sent: "accepted", received: false, receivedAt: null });
  expect(await mail.getMessage(owner, { inboxId, messageId: String(retry.payload.messageId) })).not.toHaveProperty("deliveryIssue");
});

test("non-idempotent gateway and lost-response outcomes stay unknown without another submission", async () => {
  for (const [driver, responseCode] of [
    ["cloudflare", "cloudflare:502"], ["cloudflare", "timeout"], ["cloudflare", "connection_reset"], ["ses", "connection_reset"],
  ] as const) {
    const { token } = await tests.start(owner, orgId, { inboxId, to: "other@example.net" });
    const job = await claimBackgroundJob(db, { jobTypes: [MAIL_SEND_JOB], workerId: "ambiguous", leaseMs: 60_000 });
    if (!job?.lockToken) throw new Error("Expected queued delivery test");
    const adapter = createOutboundProvider(driver, {
      accountId: "acct", apiToken: "fake", region: "us-east-1", accessKeyId: "fixture", secretAccessKey: "fixture",
    }, {
      fetch: async (_, init) => {
        if (!init?.body) throw new Error("Expected a submission body");
        if (responseCode === "timeout") throw new DOMException("Timed out", "TimeoutError");
        if (responseCode === "connection_reset") throw { code: "ECONNRESET" };
        return new Response("<html>gateway</html>", { status: 502 });
      },
      sendSes: async () => { throw { code: "ECONNRESET" }; },
    });
    expect(await mail.processSend(job, () => adapter)).toEqual({});
    await completeBackgroundJob(db, job.id, job.lockToken);
    const evidence = { responseCode, responseDetail: expect.any(String) };
    expect(await tests.status(owner, orgId, { token, inboxId })).toMatchObject({ sent: "unknown", ...evidence });
    expect(await mail.getMessage(owner, { inboxId, messageId: String(job.payload.messageId) })).toMatchObject({ status: "unknown", ...evidence });
    expect(await claimBackgroundJob(db, { jobTypes: [MAIL_SEND_JOB], workerId: "again", leaseMs: 60_000 })).toBeNull();
  }
});

test("Resend retries the same HTTP Idempotency-Key after a lost response", async () => {
  const { token } = await tests.start(owner, orgId, { inboxId, to: "other@example.net" });
  const keys: string[] = [];
  const adapter = createOutboundProvider("resend", { apiKey: "fixture" }, { fetch: async (_, init) => {
    keys.push(new Headers(init?.headers).get("idempotency-key")!);
    if (keys.length === 1) throw { code: "ECONNRESET" };
    return Response.json({ id: "resend-recovered" });
  } });
  for (const retry of [true, false]) {
    const job = await claimBackgroundJob(db, { jobTypes: [MAIL_SEND_JOB], workerId: "idempotent", leaseMs: 60_000 });
    if (!job?.lockToken) throw new Error("Expected queued delivery test");
    const { retryAt } = await mail.processSend(job, () => adapter);
    expect(Boolean(retryAt)).toBe(retry);
    if (retry) await failBackgroundJob(db, job.id, job.lockToken, { retryAt: new Date(0), safeError: "lost response" });
    else await completeBackgroundJob(db, job.id, job.lockToken);
  }
  expect(keys[0]).toBeTruthy();
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
  expect(await tests.status(owner, orgId, { token, inboxId })).toMatchObject({ sent: "accepted" });
});

test("SES throttling backs off and surfaces the last error when attempts run out", async () => {
  const { token } = await tests.start(owner, orgId, { inboxId, to: "other@example.net" });
  const fields = { region: "us-east-1", accessKeyId: "fixture-key", secretAccessKey: "fixture-secret" };
  const adapter = createOutboundProvider("ses", fields, {
    sendSes: async () => {
      throw { name: "ThrottlingException", message: "Maximum sending rate exceeded", $metadata: { httpStatusCode: 400 } };
    },
  });
  for (const delay of [30_000, 60_000, 0]) {
    const job = await claimBackgroundJob(db, { jobTypes: [MAIL_SEND_JOB], workerId: "quota", leaseMs: 60_000 });
    if (!job?.lockToken) throw new Error("Expected delivery test");
    const before = Date.now();
    const { retryAt } = await mail.processSend({ ...job, maxAttempts: 3 }, () => adapter);
    if (delay) {
      expect(retryAt!.getTime()).toBeGreaterThanOrEqual(before + delay);
      expect(retryAt!.getTime()).toBeLessThanOrEqual(Date.now() + delay);
      await failBackgroundJob(db, job.id, job.lockToken, { retryAt: new Date(0), safeError: "Throttled" });
    } else {
      expect(retryAt).toBeUndefined();
      await completeBackgroundJob(db, job.id, job.lockToken);
    }
  }
  expect(await tests.status(owner, orgId, { inboxId, token })).toMatchObject({
    sent: "failed", responseCode: "400", responseDetail: "ThrottlingException: Maximum sending rate exceeded",
  });
});

test("exposes a permanent Cloudflare plan restriction on the failed delivery test", async () => {
  const { token } = await tests.start(owner, orgId, { inboxId, to: "other@example.net" });
  const job = await claimBackgroundJob(db, { jobTypes: [MAIL_SEND_JOB], workerId: "restricted", leaseMs: 60_000 });
  if (!job?.lockToken) throw new Error("Expected delivery test");
  const result = await mail.processSend(job, () => createOutboundProvider("cloudflare", { accountId: "acct", apiToken: "token" }, {
    fetch: async () => Response.json({ success: false, errors: [{ code: 10208 }] }, { status: 403 }),
  }));
  await completeBackgroundJob(db, job.id, job.lockToken);
  expect(result.retryAt).toBeUndefined();
  expect(await tests.status(owner, orgId, { inboxId, token })).toMatchObject({ sent: "failed", responseCode: "cloudflare:10208" });
  expect(await mail.getMessage(owner, { inboxId, messageId: String(job.payload.messageId) })).toMatchObject({
    status: "failed", responseCode: "cloudflare:10208",
  });
});

test("stores the Cloudflare schema rejection for the failed message and delivery test", async () => {
  const { token } = await tests.start(owner, orgId, { inboxId, to: "other@example.net" });
  const job = await claimBackgroundJob(db, { jobTypes: [MAIL_SEND_JOB], workerId: "schema", leaseMs: 60_000 });
  if (!job?.lockToken) throw new Error("Expected delivery test");
  const responseDetail = "Invalid sender address [redacted] [redacted] [redacted]";
  const vendorMessage = "Invalid sender address cfut_testFixture123 re_testFixture456 AKIA1234567890ABCDEF";
  const result = await mail.processSend(job, () => createOutboundProvider("cloudflare", { accountId: "acct", apiToken: "token" }, {
    fetch: async () => Response.json({ success: false, errors: [{ code: 10001, message: vendorMessage }] }, { status: 400 }),
  }));
  await completeBackgroundJob(db, job.id, job.lockToken);
  expect(result.retryAt).toBeUndefined();
  const messageId = String(job.payload.messageId);
  const [attempt] = await db.select().from(outboundAttempts).where(eq(outboundAttempts.messageId, messageId));
  const [event] = await db.select().from(deliveryEvents).where(eq(deliveryEvents.outboundAttemptId, attempt!.id));
  expect(event?.payload).toEqual({ responseDetail });
  const failure = { responseCode: "cloudflare:10001", responseDetail };
  expect(await tests.status(owner, orgId, { inboxId, token })).toMatchObject({ sent: "failed", ...failure });
  expect(await mail.getMessage(owner, { inboxId, messageId })).toMatchObject({ status: "failed", ...failure });
});

test("requires an explicit recipient when the inbox has no inbound provider", async () => {
  await db.update(domains).set({ receiveProviderId: null }).where(eq(domains.id, "test-domain"));
  await expect(tests.start(owner, orgId, { inboxId })).rejects.toBeInstanceOf(ValidationError);
  expect(await tests.start(owner, orgId, { inboxId, to: "external@example.net" })).toMatchObject({
    to: "external@example.net", mode: "outbound",
  });
});

test("manual inbound proof must follow the current domain setup and match its active provider", async () => {
  const domainId = "manual-domain";
  const query = { inboxId: "manual-inbox", token: "ABCDEFG234" };
  const email = "test@manual.example.org";
  const subject = `OpenAgentInbox delivery test ${query.token}`;
  const providerId = "manual-provider";
  await db.insert(providerConnections).values({
    id: providerId, organizationId: orgId, driver: "cloudflare", name: "Manual receiving",
    capabilities: { receive: true, send: false }, encryptedConfig: { encrypted: "fixture" },
  });
  await db.insert(domains).values({
    id: domainId, organizationId: orgId, name: "manual.example.org", status: "verified", receiveProviderId: providerId,
  });
  await db.insert(inboxes).values({ id: query.inboxId, organizationId: orgId, domainId, email });
  const ingest = async (key: string) => mail.ingest({
    inboxId: query.inboxId, organizationId: orgId, providerConnectionId: providerId, providerMessageKey: key,
    raw: await composeMimeBytes({ from: { address }, to: [{ address: email }], subject, text: key }),
  });
  const status = () => tests.status(owner, orgId, query);
  const noProof = { received: false, receivedAt: null, sent: "unknown" } as const;
  await ingest("old");
  const original = await status();
  expect(original).toMatchObject({ received: true, sent: "unknown" });
  await db.update(domains).set({ receiveProviderId: "test-connection" }).where(eq(domains.id, domainId));
  expect(await status()).toEqual(noProof);
  await db.update(domains).set({ receiveProviderId: providerId }).where(eq(domains.id, domainId));
  await db.update(domains).set({ setupDetails: { inboundTestSince: new Date().toISOString() } }).where(eq(domains.id, domainId));
  expect(await status()).toEqual(noProof);
  await ingest("new");
  expect(await status()).toMatchObject({ received: true, sent: "unknown" });
  await db.update(inboxes).set({ active: false }).where(eq(inboxes.id, query.inboxId));
  expect(await status()).toEqual(noProof);
  await db.update(inboxes).set({ active: true }).where(eq(inboxes.id, query.inboxId));
  await db.update(providerConnections).set({ updatedAt: new Date() }).where(eq(providerConnections.id, providerId));
  expect(await status()).toEqual(noProof);
});
