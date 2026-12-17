import { PGlite } from "@electric-sql/pglite";
import { attachments, createDbClient, domains, inboxes, member, messageRecipients, messages, organization, runMigrations, threads, user } from "@openagentinbox/db";
import { ConflictError, ForbiddenError, ValidationError, type ActorContext } from "@openagentinbox/shared";
import { MemoryStreamingStorage } from "@openagentinbox/storage";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { AuthzService } from "../src/authz";
import type { InboxFolder } from "../src/inbox-filter-input";
import { InboxService } from "../src/inbox-service";
import { MessageService } from "../src/message-service";
import { SearchService } from "../src/search-service";

const connection = createDbClient({ pglite: new PGlite() });
const { db } = connection;
const authz = new AuthzService(db, { verifySession: async () => null, verifyApiKey: async () => null, verifyOAuthToken: async () => null });
const mail = new MessageService(db, authz, new MemoryStreamingStorage());
const search = new SearchService(db, authz);
const managedInboxes = new InboxService(db, authz);
const owner: ActorContext = { credential: "session", userId: "owner", scopes: [] };
const outsider: ActorContext = { credential: "session", userId: "outsider", scopes: [] };
const scope = { organizationId: "org-a" };
const date = (day: number) => new Date(Date.UTC(2026, 0, day));

beforeAll(async () => {
  await runMigrations(db);
  await db.insert(user).values([
    { id: "owner", name: "Owner", email: "owner@example.com" },
    { id: "outsider", name: "Outsider", email: "outsider@example.com" },
  ]);
  await db.insert(organization).values([
    { id: "org-a", name: "Organization A", slug: "org-a" },
    { id: "org-b", name: "Organization B", slug: "org-b" },
  ]);
  await db.insert(member).values([
    { id: "member-a", organizationId: "org-a", userId: "owner", role: "owner" },
    { id: "member-b", organizationId: "org-b", userId: "owner", role: "owner" },
    { id: "member-c", organizationId: "org-b", userId: "outsider", role: "owner" },
  ]);
  await db.insert(domains).values([
    { id: "domain-a", organizationId: "org-a", name: "example.com", status: "verified" },
    { id: "domain-a-alternate", organizationId: "org-a", name: "alternate.example.com", status: "verified" },
    { id: "domain-a-pending", organizationId: "org-a", name: "pending.example.com" },
    { id: "domain-b", organizationId: "org-b", name: "private.example.com", status: "verified" },
  ]);
  await db.insert(inboxes).values([
    { id: "inbox-a", organizationId: "org-a", domainId: "domain-a", email: "a@example.com" },
    { id: "inbox-b", organizationId: "org-b", domainId: "domain-b", email: "b@private.example.com" },
  ]);
  await db.insert(threads).values([
    { id: "thread-a", organizationId: "org-a", inboxId: "inbox-a" },
    { id: "thread-b", organizationId: "org-b", inboxId: "inbox-b" },
  ]);
  const source = {
    ...scope, inboxId: "inbox-a", threadId: "thread-a", fromAddress: "sender@example.com",
    subject: "Invoice dispatch", direction: "inbound" as const, status: "received" as const,
  };
  await db.insert(messages).values([
    { ...source, id: "outbound", rawStorageKey: "outbound", direction: "outbound", status: "sent", readAt: date(5), messageAt: date(5) },
    { ...source, id: "read", rawStorageKey: "read", readAt: date(4), messageAt: date(4) },
    { ...source, id: "inbound", rawStorageKey: "inbound", fromName: "Billing Team", subject: "Invoice 25% due", messageAt: date(3) },
    { ...source, id: "archived", rawStorageKey: "archived", starred: true, archivedAt: date(3), messageAt: date(2) },
    { ...source, id: "sent-archived", rawStorageKey: "sent-archived", archivedAt: date(3), direction: "outbound", status: "failed", messageAt: date(1) },
    { ...source, id: "outside", rawStorageKey: "outside", organizationId: "org-b", inboxId: "inbox-b", threadId: "thread-b", messageAt: date(6) },
  ]);
  await db.insert(messageRecipients).values([
    { messageId: "outbound", kind: "cc", email: "copy@example.com", name: "Copy", position: 0 },
    { messageId: "outbound", kind: "to", email: "client@example.com", name: "Customer", position: 1 },
    { messageId: "inbound", kind: "to", email: "accounting@example.com", name: "Accounting", position: 0 },
  ]);
  await db.insert(attachments).values([
    { messageId: "inbound", storageKey: "file", size: 10, mimeType: "application/pdf", contentDisposition: "attachment" },
    { messageId: "read", storageKey: "inline", size: 20, mimeType: "image/png", contentDisposition: "inline", contentId: "logo" },
  ]);
}, 30_000);

afterAll(() => connection.close());

test("inbox categories keep archive, outgoing and unread activity in the right workspace views", async () => {
  const expected: Record<InboxFolder, string[]> = {
    trash: [], spam: [], all: ["outbound", "read", "inbound", "archived", "sent-archived"], inbox: ["read", "inbound"],
    sent: ["outbound", "sent-archived"], unread: ["inbound"], starred: ["archived"], archived: ["archived", "sent-archived"],
  };
  for (const [folder, ids] of Object.entries(expected)) {
    expect((await mail.listInboxMessages(owner, { ...scope, folder: folder as InboxFolder })).items.map(({ id }) => id)).toEqual(ids);
  }
  const sent = await mail.listInboxMessages(owner, { ...scope, folder: "sent" });
  expect(sent.items[0]).toMatchObject({ recipientAddress: "client@example.com", recipientName: "Customer", status: "sent" });
  expect(sent.items[1]).toMatchObject({ recipientAddress: null, recipientName: null, status: "failed" });
  expect((await mail.listInboxMessages(outsider, { ...scope, folder: "all" })).items).toEqual([]);
  await expect(mail.listInboxMessages(outsider, { ...scope, inboxId: "inbox-a", folder: "all" })).rejects.toBeInstanceOf(ForbiddenError);
  await expect(mail.listInboxMessages(owner, { ...scope, inboxId: "inbox-b", folder: "all" })).rejects.toBeInstanceOf(ValidationError);
  expect((await mail.listMessages(owner, { inboxId: "inbox-a" })).items.map(({ id }) => id)).toEqual(["outbound", "read", "inbound"]);
  expect((await mail.listMessages(owner, {}, "org-a")).items.map(({ id }) => id)).toEqual(["outbound", "read", "inbound"]);
  expect((await mail.listMessages(owner, {}, "org-b")).items.map(({ id }) => id)).toEqual(["outside"]);
  expect((await mail.listMessages(outsider, {}, "org-a")).items).toEqual([]);
});

test("structured criteria precede pagination and combine with text search", async () => {
  const criteria = { from: "billing team", to: "ACCOUNTING", subject: "25%", unread: true, starred: false, hasAttachments: true };
  const filtered = await mail.listInboxMessages(owner, { ...scope, folder: "all", criteria, limit: 1 });
  expect(filtered.items.map(({ id }) => id)).toEqual(["inbound"]);
  expect(filtered.nextCursor).toBeNull();
  expect((await mail.listInboxMessages(owner, { ...scope, folder: "all", criteria: { subject: "% dispatch" } })).items).toEqual([]);
  expect((await mail.listInboxMessages(owner, { ...scope, folder: "inbox", criteria: { hasAttachments: false } })).items.map(({ id }) => id)).toEqual(["read"]);

  const first = await search.searchInboxMessages(owner, { ...scope, folder: "all", query: "Invoice", criteria: { hasAttachments: false }, limit: 1 });
  expect(first.nextCursor).toBeString();
  const second = await search.searchInboxMessages(owner, { ...scope, folder: "all", query: "Invoice", criteria: { hasAttachments: false }, limit: 1, cursor: first.nextCursor! });
  expect(second.items[0]?.id).toBeDefined();
  expect(second.items[0]?.id).not.toBe(first.items[0]?.id);
  await expect(search.searchInboxMessages(owner, { ...scope, folder: "sent", query: "Invoice", cursor: first.nextCursor! })).rejects.toBeInstanceOf(ValidationError);
  expect((await search.searchInboxMessages(owner, { ...scope, folder: "sent", query: "Invoice", criteria: { to: "customer" } })).items).toEqual([
    expect.objectContaining({ id: "outbound", status: "sent", recipientAddress: "client@example.com", readAt: date(5), archivedAt: null, starred: false }),
  ]);
  expect((await search.searchInboxMessages(outsider, { ...scope, folder: "all", query: "Invoice" })).items).toEqual([]);
});

test("inboxes and aliases require a verified domain in the same workspace and use dot-atom local parts", async () => {
  for (const domainId of ["domain-a-pending", "domain-b"]) {
    await expect(managedInboxes.create(owner, "org-a", { domainId, localPart: "address" })).rejects.toThrow("Select a verified domain");
    await expect(managedInboxes.addAlias(owner, "inbox-a", { domainId, localPart: "address" })).rejects.toThrow("Select a verified domain");
  }
  for (const localPart of [".start", "end.", "two..dots", "has space", "a@b", "x".repeat(65)]) {
    await expect(managedInboxes.create(owner, "org-a", { domainId: "domain-a", localPart })).rejects.toBeInstanceOf(ValidationError);
  }
  const inbox = await managedInboxes.create(owner, "org-a", { domainId: "domain-a", localPart: "Mail.Team+Tag" });
  expect(inbox.email).toBe("mail.team+tag@example.com");
  const renamed = await managedInboxes.update(owner, inbox.id, { localPart: "Mail.Team" });
  expect(renamed).toMatchObject({ domainId: "domain-a", email: "mail.team@example.com" });
  const alias = await managedInboxes.addAlias(owner, inbox.id, { domainId: "domain-a-alternate", localPart: "Alias+Tag" });
  expect(alias).toMatchObject({ domainId: "domain-a-alternate", email: "alias+tag@alternate.example.com" });
  await expect(managedInboxes.create(owner, "org-a", { domainId: "domain-a-alternate", localPart: "ALIAS+TAG" }))
    .rejects.toBeInstanceOf(ConflictError);
  await expect(managedInboxes.addAlias(owner, inbox.id, { domainId: "domain-a", localPart: "Mail.Team" }))
    .rejects.toBeInstanceOf(ConflictError);
});

test("replacing a catch-all leaves the other domains' catch-alls intact", async () => {
  const first = await managedInboxes.create(owner, "org-a", { domainId: "domain-a", localPart: "first", isCatchAll: true });
  const alternate = await managedInboxes.create(owner, "org-a", { domainId: "domain-a-alternate", localPart: "alternate", isCatchAll: true });
  const last = await managedInboxes.create(owner, "org-a", { domainId: "domain-a", localPart: "last", isCatchAll: true });
  expect((await managedInboxes.get(owner, first.id)).isCatchAll).toBe(false);
  expect((await managedInboxes.get(owner, alternate.id)).isCatchAll).toBe(true);
  await managedInboxes.update(owner, first.id, { isCatchAll: true });
  expect((await managedInboxes.get(owner, last.id)).isCatchAll).toBe(false);
  expect((await managedInboxes.get(owner, alternate.id)).isCatchAll).toBe(true);
});

test("an address stays reserved when another workspace verifies its domain", async () => {
  await db.insert(domains).values([
    { id: "old-domain", organizationId: "org-a", name: "transfer.example.com", status: "failed" },
    { id: "new-domain", organizationId: "org-b", name: "transfer.example.com", status: "verified" },
  ]);
  await db.insert(inboxes).values({ organizationId: "org-a", domainId: "old-domain", email: "existing@transfer.example.com" });
  await expect(managedInboxes.addAlias(outsider, "inbox-b", { domainId: "new-domain", localPart: "Existing" }))
    .rejects.toBeInstanceOf(ConflictError);
});
