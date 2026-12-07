import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { createDbClient, domains, inboxAliases, inboxes, member, messages, organization, outboxEvents, runMigrations, user } from "@openagentinbox/db";
import { NotFoundError, type ActorContext } from "@openagentinbox/shared";
import { MemoryStreamingStorage } from "@openagentinbox/storage";
import { eq } from "drizzle-orm";
import { AuthzService, InboxService, MessageService, ProviderIngressService, ProviderService } from "../src";

const { db, close } = createDbClient({ pglite: new PGlite() });
const storage = new MemoryStreamingStorage();
const authz = new AuthzService(db, {
  verifySession: async () => null, verifyApiKey: async () => null, verifyOAuthToken: async () => null,
});
const providers = new ProviderService(db, authz, { env: { APP_ENCRYPTION_KEY: "ab".repeat(32) } });
const inboxService = new InboxService(db, authz);
const messageService = new MessageService(db, authz, storage);
const ingress = new ProviderIngressService(db, storage, providers, messageService);
const actor: ActorContext = { credential: "session", userId: "owner", scopes: [] };
const secret = "ingress-webhook-connection-secret";

function signedRequest(providerId: string, recipient: string, raw: string, sentBody = raw) {
  const pathname = `/webhooks/providers/${providerId}`;
  const stamp = String(Math.floor(Date.now() / 1000));
  const sender = "external@partner.example";
  const digest = createHash("sha256").update(raw).digest("hex");
  const signature = createHmac("sha256", secret).update([stamp, sender, recipient, pathname, digest].join("\n")).digest("hex");
  return new Request("https://inbox.example.com" + pathname, {
    method: "POST", body: sentBody,
    headers: { "x-oai-timestamp": stamp, "x-oai-signature": signature, "x-oai-from": sender, "x-oai-to": recipient },
  });
}

beforeAll(async () => {
  await runMigrations(db);
  await db.insert(user).values({ id: "owner", name: "Owner", email: "owner@example.com" });
  await db.insert(organization).values([
    { id: "a", name: "Tenant A", slug: "tenant-a" }, { id: "b", name: "Tenant B", slug: "tenant-b" },
  ]);
  await db.insert(member).values([
    { id: "member-a", organizationId: "a", userId: "owner", role: "owner" },
    { id: "member-b", organizationId: "b", userId: "owner", role: "owner" },
  ]);
});
afterAll(close);

test("verified ingress routes envelope aliases by their domain, preserves MIME bytes, and isolates providers", async () => {
  const connection = await providers.create(actor, "a", {
    driver: "cloudflare", name: "Alias worker", fields: { webhookSecret: secret },
  });
  const sameOrgOther = await providers.create(actor, "a", {
    driver: "cloudflare", name: "Primary worker", fields: { webhookSecret: secret },
  });
  const other = await providers.create(actor, "b", {
    driver: "cloudflare", name: "Worker", fields: { webhookSecret: secret },
  });
  await db.insert(domains).values([
    { id: "primary", name: "example.com", organizationId: "a", status: "verified", receiveProviderId: sameOrgOther.id },
    { id: "alias-domain", name: "aliases.example.com", organizationId: "a", status: "verified", receiveProviderId: connection.id },
    { id: "decoy", name: "example.net", organizationId: "b", status: "verified", receiveProviderId: other.id },
  ]);
  await db.insert(inboxes).values([
    { id: "authorized", organizationId: "a", email: "box@example.com", domainId: "primary" },
    { id: "unrelated", organizationId: "b", email: "decoy@example.net", domainId: "decoy" },
  ]);
  await db.insert(inboxAliases).values({
    id: "alias", organizationId: "a", inboxId: "authorized", domainId: "alias-domain", email: "alias@aliases.example.com",
  });
  await expect(db.insert(inboxAliases).values({
    organizationId: "b", inboxId: "authorized", domainId: "decoy", email: "invalid@example.net",
  }).execute()).rejects.toThrow();
  const raw = "From: sender@example.com\r\nTo: decoy@example.net\r\nSubject: Original\r\nMessage-ID: <test@example.com>\r\n\r\nMime body\r\n";
  const recipient = "ALIAS@ALIASES.EXAMPLE.COM";
  await expect(ingress.receive(connection.id, signedRequest(connection.id, recipient, raw, raw + "altered"))).rejects.toThrow();
  await ingress.receive(sameOrgOther.id, signedRequest(sameOrgOther.id, recipient, raw));
  await ingress.receive(other.id, signedRequest(other.id, recipient, raw));
  expect(await db.select().from(messages)).toHaveLength(0);
  await ingress.receive(connection.id, signedRequest(connection.id, recipient, raw));
  await ingress.receive(connection.id, signedRequest(connection.id, recipient, raw));

  const rows = await db.select().from(messages);
  expect(rows).toMatchObject([{ inboxId: "authorized", messageId: "<test@example.com>" }]);
  expect(rows).toHaveLength(1);
  expect(await new Response(await storage.download(rows[0]!.rawStorageKey)).text()).toBe(raw);
  expect(await db.select().from(outboxEvents)).toMatchObject([{ eventType: "message.received", inboxId: "authorized" }]);
});

test("unmatched recipients use their domain's catch-all and preserve raw source and remote image status", async () => {
  const connection = await providers.create(actor, "b", {
    driver: "cloudflare", name: "Receive for B",
    fields: { webhookSecret: secret },
  });
  await db.insert(domains).values([
    { id: "tenant-b", name: "tenant-b.example", organizationId: "b", status: "verified", receiveProviderId: connection.id },
    { id: "other-b", name: "other-b.example", organizationId: "b", status: "verified", receiveProviderId: connection.id },
  ]);

  const firstCatchAll = await inboxService.create(actor, "b", {
    domainId: "tenant-b", localPart: "triage", isCatchAll: true,
  });
  const activeCatchAll = await inboxService.create(actor, "b", {
    domainId: "tenant-b", localPart: "catchall", isCatchAll: true,
  });
  const otherCatchAll = await inboxService.create(actor, "b", {
    domainId: "other-b", localPart: "catchall", isCatchAll: true,
  });
  const listed = await inboxService.list(actor, "b");
  expect(listed.find((i) => i.id === firstCatchAll.id)?.isCatchAll).toBe(false);
  expect(listed.find((i) => i.id === activeCatchAll.id)?.isCatchAll).toBe(true);
  expect(listed.find((i) => i.id === otherCatchAll.id)?.isCatchAll).toBe(true);

  const raw = [
    "From: external@partner.example",
    "To: unknown-recipient@tenant-b.example",
    "Subject: Unmatched catch-all test",
    "Message-ID: <catchall-msg@partner.example>",
    "MIME-Version: 1.0",
    "Content-Type: text/html; charset=utf-8",
    "",
    '<p>Hello</p><img src="https://cdn.partner.example/hero.png" alt="Hero">',
    "",
  ].join("\r\n");
  const recipient = "unknown-recipient@tenant-b.example";
  await ingress.receive(connection.id, signedRequest(connection.id, recipient, raw));
  expect((await messageService.listMessages(actor, { inboxId: otherCatchAll.id })).items).toHaveLength(0);
  await ingress.receive(connection.id, signedRequest(connection.id, "missing@other-b.example", raw));
  expect((await messageService.listMessages(actor, { inboxId: otherCatchAll.id })).items).toHaveLength(1);

  const page = await messageService.listMessages(actor, { inboxId: activeCatchAll.id });
  expect(page.items).toHaveLength(1);
  const messageId = page.items[0]!.id;

  const blockedDetail = await messageService.getMessage(actor, { inboxId: activeCatchAll.id, messageId });
  expect(blockedDetail.remoteImageCount).toBe(1);
  expect(blockedDetail.remoteImagesLoaded).toBe(false);
  expect(blockedDetail.sanitizedHtml).not.toContain("cdn.partner.example");

  const allowedDetail = await messageService.getMessage(actor, {
    inboxId: activeCatchAll.id, messageId, allowRemoteImages: true,
  });
  expect(allowedDetail.remoteImageCount).toBe(1);
  expect(allowedDetail.remoteImagesLoaded).toBe(true);
  expect(allowedDetail.sanitizedHtml).toContain("cdn.partner.example");

  const rawSource = await messageService.getRawMessage(actor, { inboxId: activeCatchAll.id, messageId });
  expect(rawSource.available).toBe(true);
  expect(rawSource.truncated).toBe(false);
  expect(rawSource.raw).toBe(raw);
});

test("alias routing and ingestion both require a verified primary inbox domain", async () => {
  const provider = await providers.create(actor, "a", {
    driver: "cloudflare", name: "Verify both domains", fields: { webhookSecret: secret },
  });
  await db.insert(domains).values([
    { id: "failed-primary", name: "primary.example", organizationId: "a", status: "failed" },
    { id: "verified-alias", name: "alternate.example", organizationId: "a", status: "verified", receiveProviderId: provider.id },
  ]);
  await db.insert(inboxes).values({ id: "alias-target", organizationId: "a", email: "inbox@primary.example", domainId: "failed-primary" });
  const recipient = "alias@alternate.example";
  await db.insert(inboxAliases).values({
    organizationId: "a", inboxId: "alias-target", domainId: "verified-alias", email: recipient,
  });
  const raw = "From: sender@example.com\r\nTo: alias@alternate.example\r\nSubject: Test\r\n\r\nBody\r\n";
  const ingest = spyOn(messageService, "ingest");
  try {
    await ingress.receive(provider.id, signedRequest(provider.id, recipient, raw));
    expect(ingest).not.toHaveBeenCalled();
  } finally {
    ingest.mockRestore();
  }
  await expect(messageService.ingest({
    organizationId: "a", inboxId: "alias-target", providerConnectionId: provider.id, providerMessageKey: "stale-alias",
    route: { domainId: "verified-alias", recipient }, raw: Buffer.from(raw),
  })).rejects.toBeInstanceOf(NotFoundError);
  await db.update(domains).set({ status: "verified" }).where(eq(domains.id, "failed-primary"));
  await ingress.receive(provider.id, signedRequest(provider.id, recipient, raw));
  expect(await db.select().from(messages).where(eq(messages.inboxId, "alias-target"))).toHaveLength(1);
});
