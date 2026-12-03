import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { createDbClient, inboxAliases, inboxes, member, messages, organization, outboxEvents, runMigrations, user } from "@openagentinbox/db";
import type { ActorContext } from "@openagentinbox/shared";
import { MemoryStreamingStorage } from "@openagentinbox/storage";
import { AuthzService, MessageService, ProviderIngressService, ProviderService } from "../src";

const { db, close } = createDbClient({ pglite: new PGlite() });
const storage = new MemoryStreamingStorage();
const authz = new AuthzService(db, {
  verifySession: async () => null, verifyApiKey: async () => null, verifyOAuthToken: async () => null,
});
const providers = new ProviderService(db, authz, { env: { APP_ENCRYPTION_KEY: "ab".repeat(32) } });
const ingress = new ProviderIngressService(db, storage, providers, new MessageService(db, authz, storage));
const actor: ActorContext = { credential: "session", userId: "owner", scopes: [] };
const secret = "ingress-webhook-connection-secret";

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

test("verified ingress routes envelope aliases, preserves MIME bytes, and deduplicates replay", async () => {
  const connection = await providers.create(actor, "a", {
    direction: "inbound", driver: "cloudflare", name: "Worker", fields: { webhookSecret: secret },
  });
  const other = await providers.create(actor, "b", {
    direction: "inbound", driver: "cloudflare", name: "Worker", fields: { webhookSecret: secret },
  });
  await db.insert(inboxes).values([
    { id: "authorized", organizationId: "a", email: "box@example.com", inboundProviderId: connection.id },
    { id: "unrelated", organizationId: "b", email: "decoy@example.com", inboundProviderId: other.id },
  ]);
  await db.insert(inboxAliases).values([
    { id: "alias", organizationId: "a", inboxId: "authorized", email: "alias@example.com" },
    { id: "decoy-alias", organizationId: "b", inboxId: "unrelated", email: "alias@example.com" },
  ]);
  await expect(db.insert(inboxAliases).values({
    organizationId: "b", inboxId: "authorized", email: "invalid@example.com",
  }).execute()).rejects.toThrow();
  const pathname = `/webhooks/inbound/cloudflare/${connection.id}`;
  const raw = "From: sender@example.com\r\nTo: decoy@example.com\r\nSubject: Original\r\nMessage-ID: <test@example.com>\r\n\r\nMime body\r\n";
  const stamp = String(Math.floor(Date.now() / 1000));
  const sender = "sender@example.com";
  const recipient = "alias@example.com";
  const digest = createHash("sha256").update(raw).digest("hex");
  const signature = createHmac("sha256", secret).update([stamp, sender, recipient, pathname, digest].join("\n")).digest("hex");
  const request = (body = raw) => new Request("https://inbox.example.com" + pathname, {
    method: "POST", body,
    headers: { "x-oai-timestamp": stamp, "x-oai-signature": signature, "x-oai-from": sender, "x-oai-to": recipient },
  });
  await expect(ingress.receive(connection.id, "cloudflare", request(raw + "altered"))).rejects.toThrow();
  await ingress.receive(connection.id, "cloudflare", request());
  await ingress.receive(connection.id, "cloudflare", request());

  const rows = await db.select().from(messages);
  expect(rows).toMatchObject([{ inboxId: "authorized", messageId: "<test@example.com>" }]);
  expect(rows).toHaveLength(1);
  expect(await new Response(await storage.download(rows[0]!.rawStorageKey)).text()).toBe(raw);
  expect(await db.select().from(outboxEvents)).toMatchObject([{ eventType: "message.received", inboxId: "authorized" }]);
});
