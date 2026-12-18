import { PGlite } from "@electric-sql/pglite";
import {
  automations, automationRuns, failBackgroundJob, backgroundJobs, claimBackgroundJob, completeBackgroundJob, createDbClient, domains,
  inboxes, inboxMembers, labels, member, messages, organization, outboxEvents, providerConnections, threads, user,
} from "@openagentinbox/db";
import { composeMimeBytes } from "@openagentinbox/mail-engine";
import { ForbiddenError, type ActorContext } from "@openagentinbox/shared";
import { MemoryStreamingStorage } from "@openagentinbox/storage";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { resolve } from "node:path";
import { AuthzService } from "../src/authz";
import { AttachmentService, STORAGE_DELETE_JOB } from "../src/attachment-service";
import { AutomationService } from "../src/automation-service";
import type { AutomationDraft } from "../src/automation-input";
import { MAIL_AUTOMATION_JOB } from "../src/inbound-mail";
import { MessageService } from "../src/message-service";
import { mailFingerprint, MAIL_SEND_JOB } from "../src/outbound-mail";

const connection = createDbClient({ pglite: new PGlite() });
const { db } = connection;
const auth = new AuthzService(db, {
  verifySession: async () => null, verifyOAuthToken: async () => null, verifyApiKey: async () => null,
});
const service = new AutomationService(db, auth);
const storage = new MemoryStreamingStorage();
const mail = new MessageService(db, auth, storage);
const org = "org";
const admin: ActorContext = { userId: "admin", credential: "session", scopes: [] };
const manager = { ...admin, userId: "member" };
const viewer = { ...admin, userId: "viewer" };
const key: ActorContext = { credential: "apiKey", userId: null, organizationId: org,
  scopes: ["automations:read", "automations:manage", "messages:read"] };
const claim = () => claimBackgroundJob(db, { workerId: "test", jobTypes: [MAIL_AUTOMATION_JOB], leaseMs: 60_000 });
const receive = (subject: string, inboxId = "a", providerMessageKey = crypto.randomUUID()) => mail.ingest({
  organizationId: org, inboxId, providerConnectionId: "provider", providerMessageKey,
  raw: new TextEncoder().encode(`From: someone@example.org\r\nTo: a@example.com\r\nSubject: ${subject}\r\n\r\nBody`),
});
function draft(name: string, actions: AutomationDraft["actions"], inboxIds: string[] | null = ["a"]): AutomationDraft {
  return { name, actions, inboxIds, trigger: { match: "conditions", root: { type: "group", combinator: "or",
    children: [{ type: "condition", field: "subject", operator: "contains", value: name }] } } };
}

beforeAll(async () => {
  const migrations = readMigrationFiles({ migrationsFolder: resolve(import.meta.dir, "../../db/migrations") });
  const apply = async (index: number) => {
    for (const statement of migrations[index]!.sql) if (statement.trim()) await db.execute(sql.raw(statement));
  };
  for (let i = 0; i < 8; i++) await apply(i);
  await db.insert(organization).values({ id: org, slug: org, name: org });
  for (const role of ["admin", "member", "viewer"]) {
    await db.insert(user).values({ id: role, name: role, email: role + "@example.org" });
    await db.insert(member).values({ id: role, organizationId: org, userId: role, role });
  }
  await db.insert(providerConnections).values({ id: "provider", organizationId: org, name: "Resend", driver: "resend",
    capabilities: { send: true, receive: true }, encryptedConfig: { encrypted: "fixture" } });
  for (const id of ["a", "b"]) {
    await db.insert(domains).values({ id, organizationId: org, name: id + ".example.com", status: "verified",
      receiveProviderId: "provider", sendProviderId: "provider" });
    await db.insert(inboxes).values({ id, email: "box@" + id + ".example.com", organizationId: org, domainId: id });
  }
  await db.insert(inboxMembers).values(["member", "viewer"].map(userId => ({ userId, inboxId: "a", permission: "manage" as const })));
  await db.insert(labels).values({ id: "label", inboxId: "a", name: "Legacy" });
  await db.execute(sql`insert into inbox_automation_rules(id, inbox_id, name, action, conditions, options) values
    ('forward','a','Forward','forward','{"from":"@example.org","subjectContains":"old"}','{"to":"target@example.org"}'),
    ('tag','a','Label','label','{"recipient":"a@example.com","subjectContains":"old"}','{"labelId":"label"}'),
    ('clear','a','Filter','filter','{"subjectContains":"old"}','{"archive":false,"read":true}')`);
  await db.insert(threads).values({ id: "old-thread", organizationId: org, inboxId: "a" });
  await db.execute(sql`insert into messages(id, organization_id, inbox_id, thread_id, raw_storage_key, from_address, subject, direction, status, archived_at)
    values ('old','org','a','old-thread','raw','sender@example.org','Old','inbound','received',now())`);
  await db.execute(sql`insert into message_recipients(id,message_id,kind,email) values ('old','old','bcc','a@example.com')`);
  await db.execute(sql.raw(`insert into inbox_automation_rules(id, inbox_id, name, action, conditions, options) values
    ('gone','b','Gone','label','{}','{"labelId":"missing"}'),
    ('multiline','b','Old reply','reply','{}','{"subject":"one\\r\\ntwo\\tthree\\u007fend","text":"reply"}'),
    ('envelope','a','Envelope','filter','{"recipient":"box@a.example.com","subjectContains":"envelope"}','{"read":true}')`));
  for (let i = 8; i < migrations.length; i++) await apply(i);
}, 30_000);
afterAll(() => connection.close());

test("0008 converts all rules label-first and reuses pre-upgrade send receipts on legacy job retry", async () => {
  const rules = await service.list(admin, org, "a");
  expect(rules.map(r => r.id)).toEqual(["tag", "clear", "forward", "envelope"]);
  expect(rules[0]?.actions[0]).toMatchObject({ type: "addLabels", labelNames: ["Legacy"] });
  const fingerprint = mailFingerprint({ messageId: "old", ruleId: "forward" });
  await db.insert(backgroundJobs).values([
    { organizationId: org, jobType: MAIL_AUTOMATION_JOB, idempotencyKey: "old", payload: { messageId: "old" } },
    { organizationId: org, jobType: MAIL_SEND_JOB, idempotencyKey: "1:a:automation:" + fingerprint, payload: { messageId: "sent", fingerprint } },
  ]);
  const legacy = (await claim())!;
  await mail.processAutomation(legacy);
  await mail.processAutomation(legacy);
  await completeBackgroundJob(db, legacy.id, legacy.lockToken!);
  const send = (await claim())!;
  await mail.processAutomation(send);
  await completeBackgroundJob(db, send.id, send.lockToken!);
  expect(await claim()).toBeNull();
  expect(await db.$count(backgroundJobs, eq(backgroundJobs.jobType, MAIL_SEND_JOB))).toBe(1);
  expect(await mail.getMessage(admin, { inboxId: "a", messageId: "old" })).toMatchObject({
    readAt: expect.any(Date), archivedAt: null, labels: [],
  });
  expect((await service.runs(admin, org, "forward")).items[0]?.actionResults[0]?.status).toBe("done");
});

test("migrated triggers agree with preview for Bcc-only and envelope-only recipients", async () => {
  const asDraft = async (id: string) => {
    const { name, inboxIds, trigger, actions } = await service.get(admin, org, id);
    return { name, inboxIds, trigger, actions };
  };
  const bcc = await service.preview(admin, org, { automation: await asDraft("tag") });
  expect(bcc.find(row => row.messageId === "old")?.matched).toBe(false);
  expect((await service.runs(admin, org, "tag")).items).toEqual([]);
  const { messageId } = await receive("envelope");
  const envelope = await service.preview(admin, org, { automation: await asDraft("envelope") });
  expect(envelope.find(row => row.messageId === messageId)?.matched).toBe(true);
  expect((await service.runs(admin, org, "envelope")).items).toMatchObject([{ messageId }]);
});

test("missing labels disable migrated rules and multiline reply subjects are normalized before use", async () => {
  expect((await service.get(admin, org, "gone")).enabled).toBe(false);
  const reply = (await service.list(admin, org)).find(rule => rule.id === "multiline");
  expect(reply?.actions).toEqual([{ id: "reply", type: "autoReply", subject: "one  two three end", text: "reply" }]);
  const incoming = await receive("valid", "b");
  expect(incoming.status).toBe("received");
  expect((await service.runs(admin, org, "multiline")).items).toMatchObject([{ messageId: incoming.messageId }]);
  await service.update(admin, org, "multiline", { enabled: false });
  const job = (await claim())!;
  await mail.processAutomation(job);
  await completeBackgroundJob(db, job.id, job.lockToken!);
});

test("bad stored actions or triggers are skipped, disabled and logged without exposing content", async () => {
  const good = await service.create(admin, org, draft("recovery", [{ id: "star", type: "star" }]));
  const corrupt = async (id: string) => db.insert(automations).values({
    id, organizationId: org, inboxIds: ["a"], position: await db.$count(automations), name: "private",
    trigger: id === "bad-trigger" ? { match: "broken" } : { match: "all" },
    actions: id === "bad-trigger" ? [{ id: "s", type: "star" }] : [{ id: "reply", type: "autoReply", text: "private", subject: "bad\nsubject" }],
  });
  const log = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await corrupt("bad-actions");
    const received = await receive("recovery");
    expect(received.status).toBe("received");
    expect((await service.runs(admin, org, good.id)).items).toMatchObject([{ messageId: received.messageId }]);
    await corrupt("bad-trigger");
    const ids = (await service.list(admin, org)).map(rule => rule.id);
    expect(ids).toContain(good.id);
    for (const id of ["bad-actions", "bad-trigger"]) {
      expect(ids).not.toContain(id);
      const [stored] = await db.select().from(automations).where(eq(automations.id, id));
      expect(stored).toMatchObject({ enabled: false, revision: 2 });
    }
    expect(log.mock.calls).toHaveLength(2);
    for (const [entry] of log.mock.calls) {
      expect(JSON.parse(String(entry))).toMatchObject({ event: "automation_disabled", reason: expect.any(String) });
      expect(String(entry)).not.toContain("private");
    }
  } finally {
    log.mockRestore();
  }
});

test("OAuth preview requires message access and respects grants", async () => {
  const automation = draft("old", [{ id: "s", type: "star" }]);
  const oauth: ActorContext = { ...manager, credential: "oauth", scopes: ["automations:read"] };
  await expect(service.preview(oauth, org, { automation })).rejects.toBeInstanceOf(ForbiddenError);
  oauth.scopes.push("messages:read");
  await expect(service.preview(oauth, org, { automation: { ...automation, inboxIds: ["b"] } })).rejects.toBeInstanceOf(ForbiddenError);
  expect((await service.preview(oauth, org, { automation })).some(row => row.messageId === "old")).toBe(true);
});

test("scope cannot be widened by OR, credentials, membership or reordering across inaccessible slots", async () => {
  const scoped = draft("scope", [{ id: "s", type: "star" }]);
  const first = await service.create(manager, org, scoped);
  const global = await service.create(admin, org, { ...scoped, name: "global", inboxIds: null, enabled: false });
  const second = await service.create(manager, org, { ...scoped, name: "second" });
  await service.reorder(manager, org, { ids: [second.id, first.id] });
  expect((await service.list(admin, org)).slice(-3).map(r => r.id)).toEqual([second.id, global.id, first.id]);
  for (const actor of [manager, viewer, { ...key, inboxIds: ["a"] }, { ...key, domainIds: ["a"] }]) {
    expect((await service.list(actor, org)).map(r => r.id)).toContain(first.id);
    expect((await service.list(actor, org)).map(r => r.id)).not.toContain(global.id);
    await expect(service.create(actor, org, { ...scoped, inboxIds: null })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(service.update(actor, org, first.id, { inboxIds: ["a", "b"] })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(service.reorder(actor, org, { ids: [global.id, first.id] })).rejects.toBeInstanceOf(ForbiddenError);
  }
  await expect(service.create(viewer, org, scoped)).rejects.toBeInstanceOf(ForbiddenError);
  const received = await receive("scope a@example.com", "b");
  expect((await mail.getMessage(admin, { inboxId: "b", messageId: received.messageId! })).starred).toBe(false);
  await service.remove(manager, org, first.id);
  expect((await service.get(admin, org, global.id)).position).toBe(global.position);
});

test("ordered local actions, stop, inbox-local names, reversible folders, preview and runs", async () => {
  const first = await service.create(admin, org, draft("route", [
    { id: "l", type: "addLabels", labelNames: ["Important", "Temp"] }, { id: "a", type: "archive" },
  ], null));
  const next = draft("route", [{ id: "t", type: "moveToTrash" }, { id: "r", type: "removeLabels", labelNames: ["temp"] }]);
  await service.create(admin, org, { ...next, stopProcessing: true });
  await service.create(admin, org, draft("route", [{ id: "s", type: "markSpam" }]));
  const { messageId } = await receive("Route");
  await receive("Route", "b");
  const locator = { inboxId: "a", messageId: messageId! };
  expect(await mail.getMessage(admin, locator)).toMatchObject({ archivedAt: null, spamAt: null, trashedAt: expect.any(Date),
    labels: [expect.objectContaining({ name: "Important" })] });
  expect(await db.$count(labels, eq(labels.name, "Important"))).toBe(2);
  expect((await mail.listMessages(admin, { folder: "all" })).items.some(m => m.id === messageId)).toBe(false);
  expect((await mail.listMessages(admin, { folder: "trash" })).items[0]?.id).toBe(messageId!);
  await mail.setMessageState(admin, { ...locator, spam: true });
  expect((await mail.listMessages(admin, { folder: "spam" })).items[0]?.id).toBe(messageId!);
  await mail.setMessageState(admin, { ...locator, spam: false });
  const before = await db.$count(automationRuns);
  expect(await service.preview(manager, org, { automation: next, limit: 1 })).toMatchObject([{ messageId, matched: true, conditions: [{ matched: true }] }]);
  expect(await db.$count(automationRuns)).toBe(before);
  expect((await mail.getMessage(admin, locator)).trashedAt).toBeNull();
  const page = await service.runs(admin, org, first.id, { limit: 1 });
  expect(page.nextCursor).toBeTruthy();
  expect((await service.runs(admin, org, first.id, { cursor: page.nextCursor! })).items[0]?.messageId).toBe(messageId!);
  expect((await service.list(admin, org)).find(row => row.id === first.id)?.matchedCount).toBe(2);
});

test("drop supersedes earlier actions and retries raw MIME and attachment cleanup after a storage outage", async () => {
  await service.create(admin, org, draft("discard", [{ id: "s", type: "autoReply", text: "never" }]));
  const drop = await service.create(admin, org, draft("discard", [{ id: "d", type: "drop" }]));
  const counts = () => Promise.all([db.$count(messages), db.$count(threads), db.$count(outboxEvents), db.$count(backgroundJobs, eq(backgroundJobs.jobType, MAIL_AUTOMATION_JOB))]);
  const before = await counts();
  const key = crypto.randomUUID();
  const raw = await composeMimeBytes({
    from: { address: "sender@example.org" }, to: [{ address: "box@a.example.com" }], subject: "discard", text: "private",
    attachments: [{ filename: "private.txt", contentType: "text/plain", content: new Uint8Array([1, 2, 3]) }],
  });
  const ingest = () => mail.ingest({ organizationId: org, inboxId: "a", providerConnectionId: "provider", providerMessageKey: key, raw });
  const cleanup = new AttachmentService(db, auth, storage);
  const claimDelete = () => claimBackgroundJob(db, { workerId: "cleanup", jobTypes: [STORAGE_DELETE_JOB], leaseMs: 60_000 });
  const outage = spyOn(storage, "delete").mockRejectedValue(new Error("storage outage"));
  try {
    expect((await ingest()).status).toBe("dropped");
    expect(outage.mock.calls).toHaveLength(2);
    const job = (await claimDelete())!;
    await expect(cleanup.processStorageDelete(job)).rejects.toThrow("storage outage");
    await failBackgroundJob(db, job.id, job.lockToken!, { safeError: "storage outage", retryAt: new Date(0) });
  } finally {
    outage.mockRestore();
  }
  expect((await ingest()).status).toBe("duplicate");
  const keys: string[] = [];
  for (let job = await claimDelete(); job; job = await claimDelete()) {
    const objectKey = String(job.payload.key);
    expect(job.organizationId).toBeNull();
    expect(await storage.headObject(objectKey)).not.toBeNull();
    await cleanup.processStorageDelete(job);
    expect(await storage.headObject(objectKey)).toBeNull();
    await completeBackgroundJob(db, job.id, job.lockToken!);
    keys.push(objectKey);
  }
  expect(keys).toHaveLength(2);
  expect(keys.some(key => key.includes("/raw/"))).toBe(true);
  expect(keys.some(key => key.includes("/attachment/"))).toBe(true);
  expect(await counts()).toEqual(before);
  expect((await service.runs(admin, org, drop.id)).items).toMatchObject([{ status: "dropped", messageId: null }]);
});

test("async retries are idempotent, changed scopes suppress sends and the rolling budget fails closed", async () => {
  const rule = await service.create(admin, org, draft("auto", [{ id: "send", type: "forward", to: ["target@example.net"] }]));
  const first = await receive("auto");
  const job = (await claim())!;
  expect(job.idempotencyKey).toBe(`automation:${rule.id}:1:${first.messageId}:send`);
  await mail.processAutomation(job);
  await mail.processAutomation(job);
  await completeBackgroundJob(db, job.id, job.lockToken!);
  expect(await db.$count(messages, eq(messages.direction, "outbound"))).toBe(1);
  await receive("auto");
  await service.update(admin, org, rule.id, { inboxIds: ["b"] });
  const stale = (await claim())!;
  await mail.processAutomation(stale);
  await completeBackgroundJob(db, stale.id, stale.lockToken!);
  expect((await service.runs(admin, org, rule.id)).items[0]?.actionResults[0]?.status).toBe("skipped");
  await service.update(admin, org, rule.id, { inboxIds: ["a"] });
  await db.insert(messages).values(Array.from({ length: 48 }, (_, i) => ({
    organizationId: org, inboxId: "a", threadId: "old-thread", rawStorageKey: "raw/" + i,
    fromAddress: "box@a.example.com", direction: "outbound" as const, status: "queued" as const,
    headersJson: [{ name: "Auto-Submitted", value: "auto-replied" }],
  })));
  await receive("auto");
  await receive("auto");
  const jobs = [(await claim())!, (await claim())!];
  await Promise.all(jobs.map(job => mail.processAutomation(job)));
  const results = (await service.runs(admin, org, rule.id, { limit: 2 })).items.map(run => run.actionResults[0]);
  expect(results).toContainEqual({ actionId: "send", type: "forward", status: "failed", error: "rate limited" });
  expect(results).toContainEqual({ actionId: "send", type: "forward", status: "done" });
  expect(await db.$count(messages, eq(messages.direction, "outbound"))).toBe(50);
});

test("all persisted fields reject NUL and lone surrogates before writing JSONB", async () => {
  const valid = draft("Unicode \u{1F4E8}", [{ id: "s", type: "star" }]);
  const saved = await service.create(manager, org, valid);
  for (const invalid of ["bad\0text", "bad\ud800text", "bad\udffftext"]) {
    const cases: AutomationDraft[] = [
      { ...valid, name: invalid }, { ...valid, inboxIds: [invalid] },
      draft(invalid, valid.actions),
      draft("invalid", [{ id: invalid, type: "star" }]),
      draft("invalid", [{ id: "s", type: "addLabels", labelNames: [invalid] }]),
      draft("invalid", [{ id: "s", type: "forward", to: [invalid + "@example.org"] }]),
      draft("invalid", [{ id: "s", type: "autoReply", subject: invalid, text: "ok" }]),
      draft("invalid", [{ id: "s", type: "autoReply", text: invalid }]),
      { ...valid, trigger: { match: "conditions", root: { type: "group", combinator: "and",
        children: [{ type: "condition", field: "header", operator: "isEmpty", header: invalid }] } } },
    ];
    for (const data of cases) {
      await expect(service.create(manager, org, data)).rejects.toMatchObject({ code: "validation_error" });
      await expect(service.update(manager, org, saved.id, data)).rejects.toMatchObject({ code: "validation_error" });
    }
  }
  expect((await service.get(manager, org, saved.id)).name).toBe(valid.name);
});
