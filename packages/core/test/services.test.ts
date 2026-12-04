import { PGlite } from "@electric-sql/pglite";
import {
  aiProviderConfigs, createDbClient, decryptSecret, drafts, encryptSecret, inboxes, inboxFilters, inboxMembers, member,
  platformSettings, providerConnections, runMigrations, scheduledMessages, setupState, user,
} from "@openagentinbox/db";
import {
  ConflictError, ForbiddenError, NotFoundError, UnauthorizedError, ValidationError, type ActorContext,
} from "@openagentinbox/shared";
import { MemoryStreamingStorage } from "@openagentinbox/storage";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { AuthzService, ConfigService, DraftService, InboxFilterService, MessageService, OrganizationService, ProviderService, UserPreferenceService } from "../src";

const client = createDbClient({ pglite: new PGlite() });
const { db } = client;
const authz = new AuthzService(db, {
  verifySession: async (headers) => {
    const userId = headers.get("x-test-session");
    return userId ? { userId, credentialId: `session-${userId}` } : null;
  },
  verifyApiKey: async (key) => key === "scoped-key" ? {
    organizationId: alphaId,
    scopes: ["inboxes:read", "organizations:read"],
    inboxIds: ["alpha-primary"],
  } : null,
  verifyOAuthToken: async (token) => token === "scoped-token" ? {
    userId: "reader",
    scopes: ["messages:read"],
    organizationId: alphaId,
  } : null,
});
const organizations = new OrganizationService(db, authz);
const preferences = new UserPreferenceService(db);
const session = (userId: string): ActorContext => ({ credential: "session", userId, scopes: [] });
const admin = session("admin");
const reader = session("reader");
const outsider = session("outsider");
const configurationKey = "test-config-encryption-passphrase";
let alphaId: string;
let betaId: string;

beforeAll(async () => {
  await runMigrations(db);
  await db.insert(user).values([
    { id: "admin", email: "admin@example.org", name: "Admin", role: "admin", emailVerified: true },
    { id: "reader", email: "reader@example.org", name: "Reader", emailVerified: true },
    { id: "outsider", email: "outsider@example.org", name: "Outsider", emailVerified: true },
    { id: "invitee", email: "invitee@example.org", name: "Invitee", emailVerified: true },
    { id: "unverified", email: "unverified@example.org", name: "Unverified" },
    { id: "banned", email: "banned@example.org", name: "Banned", banned: true },
  ]);
  alphaId = (await organizations.create(admin, { name: "Alpha", slug: "alpha" })).id;
  betaId = (await organizations.create(outsider, { name: "Beta", slug: "beta" })).id;
  await db.insert(member).values({ id: "alpha-reader", organizationId: alphaId, userId: "reader", role: "viewer", createdAt: new Date() });
  await db.insert(inboxes).values([
    { id: "alpha-primary", organizationId: alphaId, email: "alpha-primary@example.org" },
    { id: "alpha-other", organizationId: alphaId, email: "alpha-other@example.org" },
    { id: "beta-primary", organizationId: betaId, email: "beta-primary@example.org" },
  ]);
  await db.insert(inboxMembers).values([
    { inboxId: "alpha-primary", userId: "reader", permission: "manage" },
    { inboxId: "alpha-primary", userId: "outsider", permission: "manage" },
  ]);
}, 30_000);

afterAll(async () => client.close());

describe("AuthzService", () => {
  test("verifies sessions and refuses ambiguous, malformed or banned credentials", async () => {
    const actor = await authz.authenticate(new Headers({ "x-test-session": "admin" }));
    expect(actor).toMatchObject({ credential: "session", userId: "admin", credentialId: "session-admin" });
    await expect(authz.authenticate(new Headers({ "x-test-session": "banned" }))).rejects.toBeInstanceOf(UnauthorizedError);
    await expect(authz.authenticate(new Headers({ "x-api-key": "invalid", authorization: "Bearer scoped-token" })))
      .rejects.toBeInstanceOf(UnauthorizedError);
    await expect(authz.authenticate(new Headers({ authorization: "Bearer two tokens" }))).rejects.toBeInstanceOf(UnauthorizedError);
    await expect(authz.requireSession(new Headers({ "x-test-session": "admin", "x-api-key": "scoped-key" })))
      .rejects.toBeInstanceOf(UnauthorizedError);
  });

  test("requires live organization membership and the appropriate inbox permission", async () => {
    expect(await authz.requireInbox(reader, "alpha-primary", "read")).toEqual({ organizationId: alphaId });
    expect(await authz.requireInbox(admin, "alpha-other", "manage")).toEqual({ organizationId: alphaId });
    await expect(authz.requireInbox(reader, "alpha-primary", "send")).rejects.toBeInstanceOf(ForbiddenError);
    await expect(authz.requireInbox(reader, "alpha-other", "read")).rejects.toBeInstanceOf(ForbiddenError);
    await expect(authz.requireInbox(outsider, "alpha-primary", "read")).rejects.toBeInstanceOf(ForbiddenError);
    await expect(authz.requireInbox(admin, "beta-primary", "read")).rejects.toBeInstanceOf(ForbiddenError);
  });

  test("enforces API key organization/inbox scopes and OAuth token user permissions", async () => {
    const key = await authz.authenticate(new Headers({ "x-api-key": "scoped-key" }));
    const oauth = await authz.authenticate(new Headers({ authorization: "Bearer scoped-token" }));
    expect(key).toMatchObject({ credential: "apiKey", organizationId: alphaId, userId: null });
    expect(oauth).toMatchObject({ credential: "oauth", organizationId: alphaId, userId: "reader" });
    expect(await authz.requireInbox(key, "alpha-primary", "read")).toEqual({ organizationId: alphaId });
    expect(await authz.requireInbox(oauth, "alpha-primary", "read", "messages:read")).toEqual({ organizationId: alphaId });
    await expect(authz.requireInbox(key, "alpha-other", "read")).rejects.toBeInstanceOf(ForbiddenError);
    await expect(authz.requireInbox({ ...key, inboxIds: undefined }, "beta-primary", "read")).rejects.toBeInstanceOf(ForbiddenError);
    await expect(authz.requireInbox(key, "alpha-primary", "send")).rejects.toBeInstanceOf(ForbiddenError);
    await expect(authz.requireOrganization(key, alphaId)).rejects.toBeInstanceOf(ForbiddenError);
    expect(await authz.requireOrganization({ ...key, inboxIds: undefined }, alphaId)).toEqual({ role: null });
    await expect(authz.requireInbox(oauth, "alpha-other", "read", "messages:read")).rejects.toBeInstanceOf(ForbiddenError);
    await expect(authz.requireInbox(oauth, "alpha-primary", "read")).rejects.toBeInstanceOf(ForbiddenError);
    await expect(authz.requirePlatformAdmin({ ...oauth, userId: "admin" })).rejects.toBeInstanceOf(UnauthorizedError);
  });
});

describe("ConfigService", () => {
  test("defaults to enhanced avatars and persists platform administrator changes", async () => {
    const service = new ConfigService(db, authz, { env: {} });
    const defaults = { publicUrl: null, publicUrlLocked: false };
    expect(await service.getSystemSettings()).toEqual({ enhancedAvatar: true, ...defaults });
    await expect(service.updateSystemSettings(outsider, { enhancedAvatar: false })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(service.updateSystemSettings({ credential: "oauth", userId: "admin", scopes: [] }, { enhancedAvatar: false }))
      .rejects.toBeInstanceOf(UnauthorizedError);
    await expect(service.updateSystemSettings(admin, { enhancedAvatar: false })).resolves.toEqual({ enhancedAvatar: false, ...defaults });
    const restarted = new ConfigService(db, authz, { env: {} });
    expect(await restarted.getSystemSettings()).toEqual({ enhancedAvatar: false, ...defaults });
    await restarted.updateSystemSettings(admin, { enhancedAvatar: true });
    expect(await service.getSystemSettings()).toEqual({ enhancedAvatar: true, ...defaults });
  });

  test("stores a public address for provider webhooks unless the environment sets one", async () => {
    const service = new ConfigService(db, authz, { env: {} });
    expect(await service.publicOrigin("http://localhost:3000")).toBe("http://localhost:3000");
    await expect(service.updateSystemSettings(admin, { publicUrl: "https://mail.example.com/inbox" })).rejects.toBeInstanceOf(ValidationError);
    expect(await service.updateSystemSettings(admin, { publicUrl: " https://Mail.Example.com/ " }))
      .toMatchObject({ publicUrl: "https://mail.example.com", publicUrlLocked: false, enhancedAvatar: true });
    expect(await service.publicOrigin("http://localhost:3000")).toBe("https://mail.example.com");
    const locked = new ConfigService(db, authz, { env: { PUBLIC_URL: "https://edge.example.net" } });
    expect(await locked.getSystemSettings()).toMatchObject({ publicUrl: "https://edge.example.net", publicUrlLocked: true });
    await expect(locked.updateSystemSettings(admin, { publicUrl: null })).rejects.toBeInstanceOf(ValidationError);
    await service.updateSystemSettings(admin, { publicUrl: null });
    expect(await service.publicOrigin("http://localhost:3000")).toBe("http://localhost:3000");
  });

  test("auto-completes fully configured providers and locks fields without exposing infrastructure or credentials", async () => {
    const env = {
        APP_ENCRYPTION_KEY: configurationKey,
        DATABASE_URL: "postgres://private-database",
        S3_BUCKET: "private-bucket",
        S3_SECRET_ACCESS_KEY: "private-s3-key",
        IMAP_HOST: "imap.example.org",
        IMAP_PORT: "993",
        IMAP_TLS: "implicit",
        IMAP_USERNAME: "inbox@example.org",
        IMAP_PASSWORD: "private-imap-password",
    };
    const service = new ConfigService(db, authz, { env, initialOrganizationId: alphaId });
    await service.initialize();
    const wizard = await service.getSetup(admin);
    expect(wizard.steps.inbound).toMatchObject({
      status: "completed", driver: "imap", envDetected: true,
      lockedFields: ["driver", "host", "port", "tls", "username", "password"],
      configuredSecretFields: ["password"],
    });
    expect(wizard.steps.outbound).toMatchObject({ status: "pending", driver: null, envDetected: false });
    expect(JSON.stringify(wizard)).not.toMatch(/DATABASE_URL|S3_|private-/);
    const [connection] = await db.select().from(providerConnections).where(eq(providerConnections.direction, "inbound"));
    expect(connection?.organizationId).toBe(alphaId);
    expect(decryptSecret(connection!.encryptedConfig.encrypted, configurationKey)).not.toContain(env.IMAP_PASSWORD);
    const runtime = await new ProviderService(db, authz, { env }).getRuntimeConnection(alphaId, connection!.id, "inbound");
    expect(runtime.fields).toMatchObject({ host: env.IMAP_HOST, password: env.IMAP_PASSWORD });
    await expect(service.saveStep(admin, "inbound", { fields: { password: "replacement" } }))
      .rejects.toBeInstanceOf(ValidationError);
    await expect(service.getSetup(reader)).rejects.toBeInstanceOf(ForbiddenError);
  });

  test("persists encrypted input, preserves wizard state and applies environment overrides on resume", async () => {
    const service = new ConfigService(db, authz, { env: { APP_ENCRYPTION_KEY: configurationKey } });
    await Promise.all([
      service.saveStep(admin, "outbound", {
        driver: "smtp",
        fields: { host: "stored.example.org", port: "587", tls: "starttls", username: "sender", password: "stored-password" },
      }),
      service.skipStep(admin, "reranker"),
    ]);
    const [stored] = await db.select().from(platformSettings).where(eq(platformSettings.key, "setup.outbound"));
    if (!stored || typeof stored.value !== "object") throw new Error("Expected stored provider settings");
    expect(stored.value.encrypted).toBeString();
    expect(JSON.stringify(stored)).not.toContain("stored-password");
    expect(decryptSecret(stored.value.encrypted, configurationKey)).toContain("stored-password");
    const [connection] = await db.select().from(providerConnections).where(eq(providerConnections.direction, "outbound"));
    expect(connection).toMatchObject({ organizationId: alphaId, enabled: true, driver: "smtp" });

    const resumed = new ConfigService(db, authz, { env: { APP_ENCRYPTION_KEY: configurationKey, SMTP_HOST: "env.example.org" } });
    const wizard = await resumed.getSetup(admin);
    expect(wizard.steps.outbound).toMatchObject({
      status: "completed", envDetected: true, fields: { host: "env.example.org" },
      lockedFields: ["host"], configuredSecretFields: ["password"],
    });
    expect(wizard.steps.reranker.status).toBe("skipped");
    expect(JSON.stringify(wizard)).not.toContain("stored-password");
    const runtime = await new ProviderService(db, authz, {
      env: { APP_ENCRYPTION_KEY: configurationKey, SMTP_HOST: "env.example.org" },
    }).getRuntimeConnection(alphaId, connection!.id, "outbound");
    expect(runtime.fields).toMatchObject({ host: "env.example.org", password: "stored-password" });
    await expect(resumed.saveStep(admin, "outbound", { fields: { DATABASE_URL: "postgres://injected" } }))
      .rejects.toBeInstanceOf(ValidationError);
    await expect(resumed.saveStep(admin, "outbound", { fields: { S3_BUCKET: "injected" } }))
      .rejects.toBeInstanceOf(ValidationError);
  });

  test("tests unsaved settings with pinned addresses and keeps network errors private", async () => {
    const seen: string[] = [];
    const service = new ConfigService(db, authz, {
      env: { APP_ENCRYPTION_KEY: configurationKey, EMBEDDING_MODEL: "test-model" },
      resolveHostname: async () => [{ address: "8.8.8.8", family: 4 }],
      verifiers: {
        inbound: async () => "unavailable",
        embedding: async ({ fields, target }) => {
          expect(target?.kind).toBe("http");
          expect(target?.addresses).toEqual([{ address: "8.8.8.8", family: 4 }]);
          expect(fields.model).toBe("test-model");
          seen.push(fields.apiKey ?? "");
          if (fields.apiKey === "failed-credential") throw new Error(fields.apiKey);
        },
      },
    });
    expect(await service.testConnection(admin, "embedding", { fields: { baseUrl: "https://models.example.org", apiKey: "test-secret" } }))
      .toEqual({ status: "passed" });
    expect(await service.testConnection(admin, "embedding", { fields: { baseUrl: "https://models.example.org", apiKey: "failed-credential" } }))
      .toEqual({ status: "failed" });
    expect(await service.testConnection(admin, "embedding", { fields: { baseUrl: "http://127.0.0.1" } }))
      .toEqual({ status: "failed" });
    expect(await service.testConnection(admin, "inbound", {
      driver: "cloudflare", fields: { webhookSecret: "unused-test-cloudflare-secret-with-32-bytes" },
    })).toEqual({ status: "unavailable" });
    expect(seen).toEqual(["test-secret", "failed-credential"]);
    expect((await service.getSetup(admin)).steps.embedding.status).toBe("pending");
  });

  test("materializes saved AI providers, and restores legacy embedding setup without stored dimensions", async () => {
    const options = {
      env: { APP_ENCRYPTION_KEY: configurationKey }, initialOrganizationId: alphaId,
      resolveHostname: async () => [{ address: "8.8.8.8", family: 4 as const }],
    };
    const service = new ConfigService(db, authz, options);
    const setup = await service.saveStep(admin, "reranker", {
      driver: "cohere-compatible", fields: { baseUrl: "https://rerank.example.org/v2", model: "rerank", apiKey: "rerank-key" },
    });
    expect(setup.steps.reranker.status).toBe("completed");
    const [reranker] = await db.select().from(aiProviderConfigs).where(eq(aiProviderConfigs.kind, "reranker"));
    expect(reranker).toMatchObject({ driver: "cohere", endpoint: "https://rerank.example.org/v2/rerank", enabled: true });
    expect(JSON.stringify(reranker)).not.toContain("rerank-key");

    const old = { driver: "openai-compatible", fields: { baseUrl: "https://models.example.org/v1", model: "legacy" } };
    await db.insert(platformSettings).values({
      key: "setup.embedding", value: { encrypted: encryptSecret(JSON.stringify(old), configurationKey) },
    });
    await db.update(setupState).set({ steps: { outbound: "completed", embedding: "completed", reranker: "completed" } });
    expect((await service.getSetup(admin)).steps.embedding.status).toBe("pending");
    const repaired = new ConfigService(db, authz, {
      ...options,
      request: async () => Response.json({ data: [{ index: 0, embedding: [1, 2, 3] }] }),
    });
    await repaired.initialize();
    const embedding = (await repaired.getSetup(admin)).steps.embedding;
    expect(embedding).toMatchObject({ status: "completed", fields: { model: "legacy", dimensions: "3" } });
    const [runtime] = await db.select().from(aiProviderConfigs).where(eq(aiProviderConfigs.kind, "embedding"));
    expect(runtime).toMatchObject({ endpoint: "https://models.example.org/v1/embeddings", dimensions: 3, enabled: true });
  });
});

describe("OrganizationService and UserPreferenceService", () => {
  test("scopes reads and commands by tenant, protects the last owner and handles duplicate slugs", async () => {
    expect((await organizations.list(admin)).map(({ id }) => id)).toEqual([alphaId]);
    await expect(organizations.get(outsider, alphaId)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(organizations.update(reader, alphaId, { name: "Changed" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(organizations.create(admin, { name: "Duplicate", slug: "alpha" })).rejects.toBeInstanceOf(ConflictError);
    const [owner] = (await organizations.listMembers(admin, alphaId)).filter(({ role }) => role === "owner");
    expect(owner).toBeDefined();
    await expect(organizations.updateMember(admin, alphaId, owner!.id, "member")).rejects.toBeInstanceOf(ConflictError);
    await expect(organizations.removeMember(admin, alphaId, owner!.id)).rejects.toBeInstanceOf(ConflictError);
    expect(await organizations.update(admin, alphaId, { name: "Alpha updated" })).toMatchObject({ name: "Alpha updated" });
  });

  test("redeems invitations once for the verified recipient and clears inbox grants on removal", async () => {
    const invite = await organizations.createInvitation(admin, alphaId, { email: "INVITEE@EXAMPLE.ORG", role: "member" });
    await expect(organizations.createInvitation(admin, alphaId, { email: "invitee@example.org", role: "viewer" }))
      .rejects.toBeInstanceOf(ConflictError);
    await expect(organizations.acceptInvitation(outsider, invite.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(organizations.acceptInvitation(session("unverified"), invite.id)).rejects.toBeInstanceOf(ForbiddenError);
    const joined = await organizations.acceptInvitation(session("invitee"), invite.id);
    expect(joined).toMatchObject({ userId: "invitee", organizationId: alphaId, role: "member" });
    await expect(organizations.acceptInvitation(session("invitee"), invite.id)).rejects.toBeInstanceOf(NotFoundError);
    await db.insert(inboxMembers).values({ inboxId: "alpha-primary", userId: "invitee", permission: "send" });
    expect(await authz.requireInbox(session("invitee"), "alpha-primary", "send")).toEqual({ organizationId: alphaId });
    await organizations.removeMember(admin, alphaId, joined.id);
    const grants = await db.select().from(inboxMembers).where(eq(inboxMembers.userId, "invitee"));
    expect(grants).toHaveLength(0);
  });

  test("persists preferences only for the requesting user", async () => {
    expect(await preferences.get(reader)).toEqual({ locale: null, theme: "system", timezone: "UTC" });
    expect(await preferences.update(reader, { locale: "zh-TW", timezone: "America/Mexico_City", theme: "dark" }))
      .toEqual({ locale: "zh-TW", timezone: "America/Mexico_City", theme: "dark" });
    expect(await preferences.get(outsider)).toEqual({ locale: null, theme: "system", timezone: "UTC" });
    await expect(preferences.update(reader, { timezone: "unknown/timezone" })).rejects.toBeInstanceOf(ValidationError);
    await expect(preferences.get(session("banned"))).rejects.toBeInstanceOf(UnauthorizedError);
  });
});

describe("InboxFilterService", () => {
  test("persists valid personal filters and isolates lists, edits and deletes by member and workspace", async () => {
    const filters = new InboxFilterService(db, authz);
    const alpha = { organizationId: alphaId };
    const first = await filters.save(admin, { ...alpha, name: " Accounts ", criteria: { from: " billing@example.org ", unread: false } });
    expect(first).toMatchObject({ name: "Accounts", criteria: { from: "billing@example.org", unread: false } });
    const reopened = new InboxFilterService(db, authz);
    expect(await reopened.list(admin, alpha)).toEqual([first]);
    expect(await filters.list(reader, alpha)).toEqual([]);
    await expect(filters.list(outsider, alpha)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(filters.list({ ...admin, credential: "oauth" }, alpha)).rejects.toBeInstanceOf(UnauthorizedError);
    await expect(filters.save(admin, { ...alpha, name: "accounts", criteria: { starred: true } })).rejects.toBeInstanceOf(ConflictError);
    await expect(filters.save(admin, { ...alpha, name: "No conditions", criteria: {} })).rejects.toBeInstanceOf(ValidationError);
    await expect(filters.save(reader, { ...alpha, id: first.id, name: "Other member", criteria: { to: "example.org" } }))
      .rejects.toBeInstanceOf(NotFoundError);
    await expect(filters.remove(reader, { ...alpha, id: first.id })).rejects.toBeInstanceOf(NotFoundError);
    await expect(filters.remove(outsider, { organizationId: betaId, id: first.id })).rejects.toBeInstanceOf(NotFoundError);
    const edited = await filters.save(admin, { ...alpha, id: first.id, name: "Order receipts", criteria: { hasAttachments: true } });
    expect(edited).toEqual({ id: first.id, name: "Order receipts", criteria: { hasAttachments: true } });
    await filters.remove(admin, { ...alpha, id: first.id });
    expect(await filters.list(admin, alpha)).toEqual([]);
  });

  test("removes personal filters when the workspace membership is revoked", async () => {
    const filters = new InboxFilterService(db, authz);
    const membership = { id: "beta-reader", organizationId: betaId, userId: "reader", role: "viewer" };
    await db.insert(member).values(membership);
    const saved = await filters.save(reader, { organizationId: betaId, name: "Unread", criteria: { unread: true } });
    await organizations.removeMember(outsider, betaId, membership.id);
    await expect(filters.list(reader, { organizationId: betaId })).rejects.toBeInstanceOf(ForbiddenError);
    expect(await db.select().from(inboxFilters).where(eq(inboxFilters.id, saved.id))).toEqual([]);
  });
});

test("unified draft and scheduled lists page through send-capable inboxes and preserve the existing schedule history", async () => {
  const sender = session("invitee");
  await db.insert(member).values({ id: "alpha-invitee-drafts", organizationId: alphaId, userId: sender.userId!, role: "member" });
  await db.insert(inboxMembers).values([
    { inboxId: "alpha-primary", userId: sender.userId!, permission: "send" },
    { inboxId: "alpha-other", userId: sender.userId!, permission: "read" },
  ]);
  const storage = new MemoryStreamingStorage();
  const list = new DraftService(db, authz, new MessageService(db, authz, storage));
  const at = new Date("2030-01-01T00:00:00.000Z");
  await db.insert(drafts).values([
    { id: "draft-primary-a", inboxId: "alpha-primary", subject: "Primary A", updatedAt: at },
    { id: "draft-primary-b", inboxId: "alpha-primary", subject: "Primary B", updatedAt: at },
    { id: "draft-other", inboxId: "alpha-other", subject: "Read only", updatedAt: at },
    { id: "draft-beta", inboxId: "beta-primary", subject: "Other organization", updatedAt: at },
  ]);
  await db.insert(scheduledMessages).values([
    { id: "schedule-a", inboxId: "alpha-primary", idempotencyKey: "a", scheduledAt: at },
    { id: "schedule-b", inboxId: "alpha-primary", idempotencyKey: "b", scheduledAt: at },
    { id: "schedule-c", inboxId: "alpha-primary", idempotencyKey: "c", scheduledAt: at, status: "cancelled" },
    { id: "schedule-other", inboxId: "alpha-other", idempotencyKey: "other", scheduledAt: at },
  ]);
  const alpha = { organizationId: alphaId };
  const firstDraftPage = await list.listInboxDrafts(sender, { ...alpha, limit: 1 });
  expect(firstDraftPage.items.map(({ id }) => id)).toEqual(["draft-primary-b"]);
  const nextDraftPage = await list.listInboxDrafts(sender, { ...alpha, limit: 1, cursor: firstDraftPage.nextCursor! });
  expect(nextDraftPage.items.map(({ id }) => id)).toEqual(["draft-primary-a"]);
  expect(nextDraftPage.nextCursor).toBeNull();
  expect(await list.listInboxDrafts(reader, alpha)).toEqual({ items: [], nextCursor: null });
  await expect(list.listInboxDrafts(sender, { ...alpha, inboxId: "alpha-other" })).rejects.toBeInstanceOf(ForbiddenError);
  await expect(list.listInboxDrafts(admin, { organizationId: betaId, inboxId: "alpha-primary" })).rejects.toBeInstanceOf(ForbiddenError);
  const firstScheduledPage = await list.listInboxScheduledMessages(sender, { ...alpha, limit: 1 });
  expect(firstScheduledPage.items.map(({ id }) => id)).toEqual(["schedule-a"]);
  const nextScheduledPage = await list.listInboxScheduledMessages(sender, { ...alpha, limit: 1, cursor: firstScheduledPage.nextCursor! });
  expect(nextScheduledPage.items.map(({ id }) => id)).toEqual(["schedule-b"]);
  expect(nextScheduledPage.nextCursor).toBeNull();
  expect((await list.listScheduled(sender, { inboxId: "alpha-primary" })).items.map(({ id }) => id))
    .toEqual(["schedule-c", "schedule-b", "schedule-a"]);
});
