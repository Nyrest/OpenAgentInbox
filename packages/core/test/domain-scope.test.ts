import { PGlite } from "@electric-sql/pglite";
import {
  createDbClient, domains, inboxes, messages, organization, outboxEvents, runMigrations, threads,
} from "@openagentinbox/db";
import { ForbiddenError, MAIL_AGENT_SCOPES, NotFoundError, type ActorContext } from "@openagentinbox/shared";
import { MemoryStreamingStorage } from "@openagentinbox/storage";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  AuthzService, DomainService, DomainSetupService, EventService, InboxService, MessageService,
  MetricsService, ProviderService, SearchService,
} from "../src";

const { db, close } = createDbClient({ pglite: new PGlite() });
const authz = new AuthzService(db, {
  verifySession: async () => null, verifyApiKey: async () => null, verifyOAuthToken: async () => null,
});
const mailboxes = new InboxService(db, authz);
const organizationId = "workspace";
const key: ActorContext = {
  credential: "apiKey", userId: null, organizationId, scopes: [...MAIL_AGENT_SCOPES],
};
const limited = { ...key, domainIds: ["allowed"] };
const deniedDomain = { status: 403, code: "domain_not_allowed" };

beforeAll(async () => {
  await runMigrations(db);
  await db.insert(organization).values([
    { id: organizationId, name: "Workspace", slug: "workspace" },
    { id: "foreign", name: "Other workspace", slug: "foreign" },
  ]);
  await db.insert(domains).values([
    { organizationId, id: "allowed", name: "allowed.example", status: "verified" },
    { organizationId, id: "denied", name: "denied.example", status: "verified" },
    { organizationId, id: "pending", name: "pending.example" },
    { organizationId: "foreign", id: "foreign", name: "foreign.example", status: "verified" },
  ]);
  await db.insert(inboxes).values([
    { organizationId, id: "a", domainId: "allowed", email: "a@allowed.example" },
    { organizationId, id: "b", domainId: "allowed", email: "b@allowed.example", isCatchAll: true },
    { organizationId, id: "c", domainId: "denied", email: "c@denied.example" },
    { organizationId: "foreign", id: "d", domainId: "foreign", email: "d@foreign.example" },
  ]);
  for (const inboxId of ["a", "c"]) {
    const scope = { organizationId, inboxId };
    await db.insert(threads).values({ ...scope, id: inboxId });
    await db.insert(messages).values({
      ...scope, id: inboxId, threadId: inboxId, rawStorageKey: inboxId, subject: "sharedterm",
      fromAddress: "sender@example.com", direction: "inbound", status: "received",
      messageAt: new Date("2026-05-02T12:00:00Z"), createdAt: new Date("2026-05-02T12:00:00Z"),
    });
    await db.insert(outboxEvents).values({ ...scope, id: inboxId, eventType: "message.received", metadata: {} });
  }
  await db.insert(outboxEvents).values({ organizationId, eventType: "workspace.updated", metadata: {} });
}, 30_000);
afterAll(close);

test("list, pagination and direct access intersect organization, domain and inbox restrictions", async () => {
  const cases: [ActorContext, string[]][] = [
    [key, ["a", "b", "c"]],
    [limited, ["a", "b"]],
    [{ ...key, inboxIds: ["a", "c"] }, ["a", "c"]],
    [{ ...limited, inboxIds: ["a", "c"] }, ["a"]],
    [{ ...limited, inboxIds: ["c"] }, []],
  ];
  for (const [actor, visible] of cases) {
    expect((await mailboxes.list(actor)).map(({ id }) => id)).toEqual(visible);
    expect((await mailboxes.listPage(actor, { organizationId, limit: 10 })).items.map(({ id }) => id)).toEqual(visible);
    for (const id of ["a", "b", "c", "d"]) {
      const read = authz.requireInbox(actor, id, "read");
      if (visible.includes(id)) await expect(read).resolves.toEqual({ organizationId });
      else await expect(read).rejects.toBeInstanceOf(ForbiddenError);
    }
  }
});

test("Mail Agent can manage inboxes only within its allowed verified domains", async () => {
  const create = (actor: ActorContext, domainId: string) =>
    mailboxes.create(actor, organizationId, { domainId, localPart: "new" });
  await expect(create(limited, "denied")).rejects.toMatchObject(deniedDomain);
  await expect(create(key, "foreign")).rejects.toMatchObject(deniedDomain);
  await expect(create({ ...key, domainIds: ["pending"] }, "pending")).rejects.toMatchObject(deniedDomain);
  const selected = { ...limited, inboxIds: ["a"] };
  await expect(create(selected, "allowed")).rejects.toBeInstanceOf(ForbiddenError);
  await expect(mailboxes.update(selected, "a", { isCatchAll: true })).rejects.toBeInstanceOf(ForbiddenError);
  await expect(mailboxes.update(limited, "c", { active: false })).rejects.toBeInstanceOf(ForbiddenError);
  await expect(mailboxes.remove(limited, "c")).rejects.toBeInstanceOf(ForbiddenError);
  const created = await create(limited, "allowed");
  expect(created.email).toBe("new@allowed.example");
  expect((await mailboxes.update(limited, created.id, { displayName: "New" })).displayName).toBe("New");
  await mailboxes.remove(limited, created.id);
});

test("alias access requires both a visible inbox and an allowed alias domain", async () => {
  const input = { domainId: "denied", localPart: "alias" };
  await expect(mailboxes.addAlias(limited, "a", input)).rejects.toMatchObject(deniedDomain);
  await expect(mailboxes.addAlias(limited, "c", { ...input, domainId: "allowed" })).rejects.toBeInstanceOf(ForbiddenError);
  const hidden = await mailboxes.addAlias(key, "a", input);
  const allowed = await mailboxes.addAlias(limited, "a", { ...input, domainId: "allowed" });
  expect(await mailboxes.listAliases(limited, "a")).toEqual([allowed]);
  await expect(mailboxes.removeAlias(limited, "a", hidden.id)).rejects.toBeInstanceOf(NotFoundError);
  await expect(mailboxes.remove(limited, "a")).rejects.toMatchObject(deniedDomain);
  await expect(mailboxes.update(limited, "a", { active: false })).rejects.toMatchObject(deniedDomain);
  await mailboxes.removeAlias(limited, "a", allowed.id);
  expect(await mailboxes.listAliases(key, "a")).toEqual([hidden]);
});

test("unified mail, threads, search and metrics ignore activity on other domains", async () => {
  const service = new MessageService(db, authz, new MemoryStreamingStorage());
  expect((await service.listInboxMessages(limited, { folder: "all" })).items.map((m) => m.id)).toEqual(["a"]);
  expect((await service.listThreads(limited)).items.map((thread) => thread.id)).toEqual(["a"]);
  const search = new SearchService(db, authz);
  expect((await search.search(limited, { query: "sharedterm" })).items.map((m) => m.id)).toEqual(["a"]);
  expect((await search.searchThreads(limited, { query: "sharedterm" })).items.map((hit) => hit.thread.id)).toEqual(["a"]);
  await expect(search.searchThreads(limited, { query: "sharedterm", inboxId: "c" })).rejects.toBeInstanceOf(ForbiddenError);
  const metrics = await new MetricsService(db, authz).overview({ ...limited, scopes: ["metrics:read"] }, organizationId, {
    from: "2026-05-02T00:00:00Z", to: "2026-05-03T00:00:00Z",
  });
  expect(metrics.totals.inboundCount).toBe(1);
  expect(metrics.breakdowns.domain.map(({ id }) => id)).toEqual(["allowed"]);
});

test("domain keys see only inbox events and cannot subscribe to an entire organization", async () => {
  const events = new EventService(db, authz, {
    encryptionKey: "ab".repeat(32), resolveHostname: async () => [{ address: "8.8.8.8", family: 4 }],
  });
  expect((await events.listEvents(limited, { organizationId })).items.map((e) => e.id)).toEqual(["a"]);
  await expect(events.listEvents(limited, { organizationId, inboxId: "c" })).rejects.toBeInstanceOf(ForbiddenError);
  const input = {
    organizationId, targetUrl: "https://hooks.example.com/events", eventTypes: ["message.received"],
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  };
  await expect(events.createSubscription(limited, input)).rejects.toBeInstanceOf(ForbiddenError);
  const global = await events.createSubscription(key, input);
  await events.createSubscription(key, { ...input, inboxId: "c" });
  await events.createSubscription(limited, { ...input, inboxId: "a" });
  expect((await events.listSubscriptions(limited, { organizationId })).items.map((s) => s.inboxId)).toEqual(["a"]);
  await expect(events.revokeSubscription(limited, { organizationId, subscriptionId: global.id }))
    .rejects.toBeInstanceOf(ForbiddenError);
});

test("domain management and setup stay scoped, while provider management remains organization-wide", async () => {
  const actor: ActorContext = { ...limited, scopes: ["domains:manage", "providers:manage"] };
  const service = new DomainService(db, authz);
  const providers = new ProviderService(db, authz, { encryptionKey: "cd".repeat(32) });
  const setup = new DomainSetupService(db, authz, providers, service, { confirmationSecret: "domain-scope" });
  expect((await service.list(actor, organizationId)).map(({ id }) => id)).toEqual(["allowed"]);
  expect((await setup.summaries(actor, organizationId)).map(({ id }) => id)).toEqual(["allowed"]);
  expect((await service.get(actor, organizationId, "allowed")).id).toBe("allowed");
  await expect(service.get(actor, organizationId, "denied")).rejects.toMatchObject(deniedDomain);
  await expect(service.create(actor, organizationId, { name: "more.example" })).rejects.toMatchObject(deniedDomain);
  await expect(service.remove(actor, organizationId, "pending")).rejects.toMatchObject(deniedDomain);
  await expect(setup.link(actor, undefined, "denied", { providerId: null })).rejects.toMatchObject(deniedDomain);
  await expect(providers.list(actor, organizationId)).resolves.toEqual([]);
  const connected = await providers.create(actor, organizationId, {
    name: "Connected", driver: "resend", fields: { apiKey: "re_test_key", webhookSecret: "whsec_" + Buffer.alloc(32).toString("base64") },
  });
  const unused = await providers.create(actor, organizationId, { name: "Unused", driver: "resend", fields: { apiKey: "re_other_key" } });
  await db.update(domains).set({ receiveProviderId: connected.id, sendProviderId: connected.id }).where(eq(domains.organizationId, organizationId));
  const visible = (["receive", "send"] as const).map((role) => ({ id: "allowed", name: "allowed.example", role }));
  expect((await providers.list(actor, organizationId)).map(({ id, domains }) => ({ id, domains }))).toEqual([
    { id: connected.id, domains: visible }, { id: unused.id, domains: [] },
  ]);
  expect((await providers.get(actor, organizationId, connected.id)).domains).toEqual(visible);
  expect((await providers.get({ ...actor, domainIds: [] }, organizationId, connected.id)).domains).toEqual([]);
});
