import { PGlite } from "@electric-sql/pglite";
import {
  backgroundJobs, claimBackgroundJob, completeBackgroundJob, createDbClient, deliveryEvents, domainDnsRecords, domains, inboxes, member,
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
  for (const [http, code] of [[409, 10206], [429, 10004]] as const) {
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
  await db.insert(domainDnsRecords).values({
    domainId, type: "TXT", name: "_openagentinbox.manual.example.org", value: "proof",
    details: { inboundTestSince: new Date().toISOString() },
  });
  expect(await status()).toEqual(noProof);
  await ingest("new");
  expect(await status()).toMatchObject({ received: true, sent: "unknown" });
  await db.update(inboxes).set({ active: false }).where(eq(inboxes.id, query.inboxId));
  expect(await status()).toEqual(noProof);
  await db.update(inboxes).set({ active: true }).where(eq(inboxes.id, query.inboxId));
  await db.update(providerConnections).set({ updatedAt: new Date() }).where(eq(providerConnections.id, providerId));
  expect(await status()).toEqual(noProof);
});
