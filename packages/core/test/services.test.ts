import { PGlite } from "@electric-sql/pglite";
import { createDbClient, decryptSecret, inboxes, inboxMembers, member, platformSettings, runMigrations, user } from "@openagentinbox/db";
import {
  ConflictError, ForbiddenError, NotFoundError, UnauthorizedError, ValidationError, type ActorContext,
} from "@openagentinbox/shared";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { AuthzService, ConfigService, OrganizationService, UserPreferenceService } from "../src";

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
  test("auto-completes fully configured providers and locks fields without exposing infrastructure or credentials", async () => {
    const service = new ConfigService(db, authz, {
      env: {
        APP_ENCRYPTION_KEY: configurationKey,
        DATABASE_URL: "postgres://private-database",
        S3_BUCKET: "private-bucket",
        S3_SECRET_ACCESS_KEY: "private-s3-key",
        IMAP_HOST: "imap.example.org",
        IMAP_PORT: "993",
        IMAP_TLS: "implicit",
        IMAP_USERNAME: "inbox@example.org",
        IMAP_PASSWORD: "private-imap-password",
      },
    });
    const wizard = await service.getSetup(admin);
    expect(wizard.steps.inbound).toMatchObject({
      status: "completed", driver: "imap", envDetected: true,
      lockedFields: ["driver", "host", "port", "tls", "username", "password"],
      configuredSecretFields: ["password"],
    });
    expect(wizard.steps.outbound).toMatchObject({ status: "pending", driver: null, envDetected: false });
    expect(JSON.stringify(wizard)).not.toMatch(/DATABASE_URL|S3_|private-/);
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
    expect(stored?.value.encrypted).toBeString();
    expect(JSON.stringify(stored)).not.toContain("stored-password");
    expect(decryptSecret(stored!.value.encrypted, configurationKey)).toContain("stored-password");

    const resumed = new ConfigService(db, authz, { env: { APP_ENCRYPTION_KEY: configurationKey, SMTP_HOST: "env.example.org" } });
    const wizard = await resumed.getSetup(admin);
    expect(wizard.steps.outbound).toMatchObject({
      status: "completed", envDetected: true, fields: { host: "env.example.org" },
      lockedFields: ["host"], configuredSecretFields: ["password"],
    });
    expect(wizard.steps.reranker.status).toBe("skipped");
    expect(JSON.stringify(wizard)).not.toContain("stored-password");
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
