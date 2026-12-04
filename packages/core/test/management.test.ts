import { afterAll, beforeAll, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import {
  backgroundJobs, createDbClient, deliveryEvents, domains, drafts, inboxes, labels, member,
  messageRecipients, messages, organization, outboundAttempts, providerConnections, runMigrations,
  scheduledMessages, threads, user, type DbClient,
} from "@openagentinbox/db";
import { CloudflareDnsService } from "@openagentinbox/providers";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError, type ActorContext } from "@openagentinbox/shared";
import { eq } from "drizzle-orm";
import { AuthzService } from "../src/authz";
import { DomainService } from "../src/domain-service";
import { InboxService, isInboxAddressAllowed } from "../src/inbox-service";
import { MetricsService } from "../src/metrics-service";
import { OrganizationService } from "../src/organizations";
import { ProviderService } from "../src/provider-service";

const owner: ActorContext = { credential: "session", userId: "a-owner", scopes: [] };
const otherOwner: ActorContext = { credential: "session", userId: "b-owner", scopes: [] };
const mailboxMember: ActorContext = { credential: "session", userId: "a-member", scopes: [] };
let connection: DbClient;
let authz: AuthzService;
let inboxService: InboxService;

beforeAll(async () => {
  connection = createDbClient({ pglite: new PGlite() });
  await runMigrations(connection.db);
  const { db } = connection;
  await db.insert(user).values([
    { id: "a-owner", name: "Owner A", email: "owner-a@example.com" },
    { id: "b-owner", name: "Owner B", email: "owner-b@example.com" },
    { id: "a-member", name: "Member A", email: "member-a@example.com" },
  ]);
  await db.insert(organization).values([
    { id: "org-a", name: "Organization A", slug: "management-a" },
    { id: "org-b", name: "Organization B", slug: "management-b" },
  ]);
  await db.insert(member).values([
    { id: "a-owner", organizationId: "org-a", userId: "a-owner", role: "owner" },
    { id: "b-owner", organizationId: "org-b", userId: "b-owner", role: "owner" },
    { id: "a-member", organizationId: "org-a", userId: "a-member", role: "member" },
  ]);
  authz = new AuthzService(db, {
    async verifySession() { return null; }, async verifyApiKey() { return null; }, async verifyOAuthToken() { return null; },
  });
  inboxService = new InboxService(db, authz);
});

afterAll(async () => {
  await connection?.close();
});

test("mail storage cleanup survives organization deletion", async () => {
  const { db } = connection;
  const service = new OrganizationService(db, authz);
  const org = await service.create(owner, { name: "Disposable", slug: "disposable" });
  const inbox = await inboxService.create(owner, org.id, { email: "disposable@example.com" });
  const [thread] = await db.insert(threads).values({ organizationId: org.id, inboxId: inbox.id }).returning();
  const rawStorageKey = "disposable/raw/example.eml";
  await db.insert(messages).values({
    organizationId: org.id, inboxId: inbox.id, threadId: thread!.id, rawStorageKey,
    fromAddress: "outside@example.com", direction: "inbound", status: "received",
  });
  await service.remove(owner, org.id);
  const [job] = await db.select().from(backgroundJobs)
    .where(eq(backgroundJobs.idempotencyKey, rawStorageKey));
  expect(job).toMatchObject({ organizationId: null, jobType: "storage.delete", payload: { key: rawStorageKey } });
});

test("provider management encrypts credentials, respects direction and tests connection health", async () => {
  let checkedPassword: string | undefined;
  const service = new ProviderService(connection.db, authz, {
    env: { APP_ENCRYPTION_KEY: "ab".repeat(32), SMTP_PASSWORD: "unrelated-global-value" },
    createOutbound(_, fields) {
      return { async testConnection() { checkedPassword = fields.password; } };
    },
  });
  const config = {
    direction: "outbound" as const, driver: "smtp" as const, name: "Private SMTP",
    fields: { host: "smtp.example.com", port: "465", tls: "implicit", username: "smtp-user", password: "org-password" },
  };
  const provider = await service.create(owner, "org-a", config);
  expect(provider.fields).toEqual({ host: "smtp.example.com", port: "465", tls: "implicit", username: "smtp-user" });
  expect(provider.configuredSecretFields).toEqual(["password"]);
  expect(JSON.stringify(provider)).not.toContain("org-password");
  const [stored] = await connection.db.select().from(providerConnections).where(eq(providerConnections.id, provider.id));
  expect(stored?.encryptedConfig.encrypted).toStartWith("v1:");
  expect(JSON.stringify(stored)).not.toContain("org-password");
  expect((await service.getRuntimeConnection("org-a", provider.id, "outbound")).fields.password).toBe("org-password");
  await expect(service.getRuntimeConnection("org-a", provider.id, "inbound")).rejects.toBeInstanceOf(NotFoundError);
  await expect(service.get(otherOwner, "org-b", provider.id)).rejects.toBeInstanceOf(NotFoundError);
  await expect(service.list(mailboxMember, "org-a")).rejects.toBeInstanceOf(ForbiddenError);
  await expect(service.create(owner, "org-a", {
    direction: "outbound", driver: "ses", name: "Ambient credentials", fields: { region: "us-east-1" },
  })).rejects.toBeInstanceOf(ValidationError);

  expect(await service.testConnection(owner, "org-a", {}, provider.id)).toEqual({ status: "passed" });
  expect(checkedPassword).toBe("org-password");
  expect((await service.get(owner, "org-a", provider.id)).health).toBe("healthy");
  const edited = await service.update(owner, "org-a", provider.id, { fields: { password: "rotated-org-password" }, enabled: false });
  expect(edited.health).toBe("unknown");
  expect(JSON.stringify(edited)).not.toContain("rotated-org-password");
  await expect(service.getRuntimeConnection("org-a", provider.id, "outbound")).rejects.toBeInstanceOf(NotFoundError);
});

test("equivalent polling mailbox identities are exclusive across named connections", async () => {
  const { db } = connection;
  const service = new ProviderService(db, authz, { env: { APP_ENCRYPTION_KEY: "ab".repeat(32) } });
  const settings = {
    direction: "inbound" as const, driver: "imap" as const, name: "Original mailbox",
    fields: { host: "mail.example.com", port: "993", tls: "implicit", username: "mailbox", password: "first-password" },
  };
  const primary = await service.create(owner, "org-a", settings);
  const equivalent = { ...settings.fields, host: "MAIL.example.com.", port: "00993", mailbox: "inbox", password: "second-password" };
  await expect(service.create(owner, "org-a", { ...settings, name: "Duplicate", fields: equivalent }))
    .rejects.toBeInstanceOf(ConflictError);
  const archive = await service.create(owner, "org-a", { ...settings, name: "Archive", fields: { ...settings.fields, mailbox: "Archive" } });
  await expect(service.update(owner, "org-a", archive.id, { fields: { mailbox: "INBOX" } })).rejects.toBeInstanceOf(ConflictError);
  await expect(service.create(otherOwner, "org-b", settings)).resolves.toMatchObject({ organizationId: "org-b" });

  const [row] = await db.select().from(providerConnections).where(eq(providerConnections.id, primary.id));
  await db.insert(providerConnections).values({ ...row!, id: "legacy-duplicate-polling", name: "Legacy duplicate", isDefault: false });
  await db.insert(inboxes).values([
    { id: "primary-polling-assignment", organizationId: "org-a", email: "primary-poll@example.com", inboundProviderId: primary.id },
    { id: "legacy-duplicate-assignment", organizationId: "org-a", email: "duplicate-poll@example.com", inboundProviderId: "legacy-duplicate-polling" },
  ]);
  await expect(service.getRuntimeConnection("org-a", primary.id, "inbound")).rejects.toBeInstanceOf(ConflictError);
  await expect(service.getRuntimeConnection("org-a", "legacy-duplicate-polling", "inbound")).rejects.toBeInstanceOf(ConflictError);
  await db.update(inboxes).set({ active: false }).where(eq(inboxes.id, "legacy-duplicate-assignment"));
  await expect(service.getRuntimeConnection("org-a", primary.id, "inbound")).resolves.toMatchObject({ id: primary.id });
});

test("domain ownership and MX are verified from live DNS independently", async () => {
  let ownerTxt: string[][] = [];
  let observedMx: { exchange: string; priority: number }[] = [];
  const service = new DomainService(connection.db, authz, {
    dns: {
      async resolveTxt(name) {
        expect(name).toBe("_openagentinbox.owned.example.com");
        return ownerTxt;
      },
      async resolveMx(name) {
        expect(name).toBe("owned.example.com");
        return observedMx;
      },
    },
  });
  const domain = await service.create(owner, "org-a", {
    name: "Owned.Example.com.", mxRecords: [{ exchange: "mx.example.com", priority: 10 }],
  });
  expect(domain.name).toBe("owned.example.com");
  const ownership = domain.dnsRecords.find((record) => record.type === "TXT");
  if (!ownership) throw new Error("Missing ownership record");
  expect((await service.verify(owner, "org-a", domain.id)).status).toBe("failed");
  await expect(service.get(otherOwner, "org-b", domain.id)).rejects.toBeInstanceOf(NotFoundError);
  await expect(service.detectCloudflareZone(owner, "org-a", domain.id)).rejects.toBeInstanceOf(ForbiddenError);

  ownerTxt = [[ownership.value.slice(0, 20), ownership.value.slice(20)]];
  observedMx = [{ exchange: "MX.EXAMPLE.COM.", priority: 10 }];
  const verified = await service.verify(owner, "org-a", domain.id);
  expect(verified.status).toBe("verified");
  expect(verified.observedMx).toEqual([{ exchange: "mx.example.com", priority: 10 }]);
  expect(verified.dnsRecords.every(({ status }) => status === "verified")).toBe(true);

  await service.update(owner, "org-a", domain.id, { mxRecords: [{ exchange: "backup.example.com", priority: 20 }] });
  const withChangedMx = await service.verify(owner, "org-a", domain.id);
  expect(withChangedMx.status).toBe("verified");
  expect(withChangedMx.dnsRecords.find(({ type }) => type === "MX")?.status).toBe("failed");
});

test("domain DNS records support SPF, DKIM (CNAME/TXT), DMARC, subdomain MX, and enforce RFC 7208/1034", async () => {
  const txtStore = new Map<string, string[][]>();
  const mxStore = new Map<string, { exchange: string; priority: number }[]>();
  const cnameStore = new Map<string, string[]>();

  const service = new DomainService(connection.db, authz, {
    dns: {
      async resolveTxt(name) { return txtStore.get(name) ?? []; },
      async resolveMx(name) { return mxStore.get(name) ?? []; },
      async resolveCname(name) { return cnameStore.get(name) ?? []; },
    },
  });

  const domain = await service.create(owner, "org-a", { name: "mail-auth.example.com" });
  const ownership = domain.dnsRecords.find((r) => r.name === "_openagentinbox.mail-auth.example.com");
  if (!ownership) throw new Error("Missing ownership TXT");

  // Reject multiple SPF records at the same name (RFC 7208) and CNAME at zone apex (RFC 1034)
  await expect(service.update(owner, "org-a", domain.id, {
    dnsRecords: [
      { type: "TXT", name: "@", content: "v=spf1 include:amazonses.com ~all" },
      { type: "TXT", name: "@", content: "v=spf1 include:_spf.mx.cloudflare.net ~all" },
    ],
  })).rejects.toBeInstanceOf(ValidationError);

  await expect(service.update(owner, "org-a", domain.id, {
    dnsRecords: [{ type: "CNAME", name: "@", content: "target.example.net" }],
  })).rejects.toBeInstanceOf(ValidationError);

  // Configure complete email DNS suite: root MX, SPF, DKIM CNAME (with underscore target), DKIM TXT, DMARC, and subdomain MX
  const updated = await service.update(owner, "org-a", domain.id, {
    dnsRecords: [
      { type: "MX", name: "@", content: "inbound-smtp.us-east-1.amazonaws.com", priority: 10 },
      { type: "MX", name: "send", content: "feedback-smtp.us-east-1.amazonses.com", priority: 10 },
      { type: "TXT", name: "@", content: "\"v=spf1 include:amazonses.com ~all\"" },
      { type: "CNAME", name: "s1._domainkey", content: "s1._domainkey.dkim.amazonses.com" },
      { type: "TXT", name: "resend._domainkey", content: "p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC" },
      { type: "TXT", name: "_dmarc", content: "v=DMARC1; p=none;" },
    ],
  });
  // Ownership TXT is always preserved alongside the 6 mail records
  expect(updated.dnsRecords.length).toBe(7);
  expect(updated.dnsRecords.find((r) => r.name === "mail-auth.example.com" && r.type === "TXT")?.value)
    .toBe("v=spf1 include:amazonses.com ~all");

  txtStore.set(ownership.name, [[ownership.value]]);
  txtStore.set("mail-auth.example.com", [["v=spf1 include:amazonses.com ~all"]]);
  txtStore.set("resend._domainkey.mail-auth.example.com", [["p=MIGfMA0G", "CSqGSIb3DQEBAQUAA4GNADCBiQKBgQC"]]);
  txtStore.set("_dmarc.mail-auth.example.com", [["v=DMARC1; p=none"]]);
  mxStore.set("mail-auth.example.com", [{ exchange: "INBOUND-SMTP.US-EAST-1.AMAZONAWS.COM.", priority: 10 }]);
  mxStore.set("send.mail-auth.example.com", [{ exchange: "feedback-smtp.us-east-1.amazonses.com.", priority: 10 }]);
  cnameStore.set("s1._domainkey.mail-auth.example.com", ["S1._DOMAINKEY.DKIM.AMAZONSES.COM."]);

  const verified = await service.verify(owner, "org-a", domain.id);
  expect(verified.status).toBe("verified");
  expect(verified.dnsRecords.every((r) => r.status === "verified")).toBe(true);

  // Publishing a second SPF record in live DNS causes SPF verification to fail (RFC 7208 PermError)
  txtStore.set("mail-auth.example.com", [
    ["v=spf1 include:amazonses.com ~all"],
    ["v=spf1 include:_spf.mx.cloudflare.net ~all"],
  ]);
  const dupSpf = await service.verify(owner, "org-a", domain.id);
  expect(dupSpf.dnsRecords.find((r) => r.name === "mail-auth.example.com" && r.type === "TXT")?.status).toBe("failed");

  // Clearing managed DNS records never deletes the ownership TXT record
  const cleared = await service.update(owner, "org-a", domain.id, { dnsRecords: [] });
  expect(cleared.dnsRecords.map((r) => r.name)).toEqual([ownership.name]);
});

test("Cloudflare applies exactly the confirmed MX preview and rejects stale and out-of-domain changes", async () => {
  let proof: string[][] = [];
  let currentMx = "old.example.com";
  let writes = 0;
  const cloudflare = new CloudflareDnsService({
    apiToken: "unused-test-token", confirmationSecret: "unused-test-confirmation-secret",
    async fetch(input, init) {
      const path = new URL(input);
      if (path.pathname.endsWith("/zones")) {
        return Response.json({ success: true, result: [{ id: "managed-zone", name: "cloudflare.example.com" }] });
      }
      if (path.pathname.endsWith("/dns_records/batch")) {
        expect(init?.method).toBe("POST");
        expect(JSON.parse(String(init?.body)).patches[0]?.content).toBe("new.example.com");
        writes++;
        return Response.json({ success: true, result: {} });
      }
      expect(path.searchParams.get("name.exact")).toBe("cloudflare.example.com");
      return Response.json({
        success: true,
        result: [{ id: "mx-id", type: "MX", name: "cloudflare.example.com", content: currentMx, priority: 10, ttl: 1 }],
      });
    },
  });
  const service = new DomainService(connection.db, authz, {
    cloudflare,
    dns: { async resolveTxt() { return proof; }, async resolveMx() { return []; } },
  });
  const domain = await service.create(owner, "org-a", { name: "cloudflare.example.com" });
  const ownership = domain.dnsRecords.find(({ type }) => type === "TXT");
  if (!ownership) throw new Error("Missing ownership record");
  const proposed = [{ type: "MX" as const, name: "@", content: "new.example.com", priority: 10 }];
  await expect(service.previewCloudflare(owner, "org-a", domain.id, proposed)).rejects.toBeInstanceOf(ForbiddenError);
  proof = [[ownership.value]];
  await service.verify(owner, "org-a", domain.id);
  expect((await service.detectCloudflareZone(owner, "org-a", domain.id))?.id).toBe("managed-zone");
  await expect(service.previewCloudflare(owner, "org-a", domain.id, [
    { ...proposed[0]!, name: "unrelated.example.com" },
  ])).rejects.toBeInstanceOf(ValidationError);

  const preview = await service.previewCloudflare(owner, "org-a", domain.id, proposed);
  expect(preview.requiresConfirmation).toBe(true);
  expect(preview.confirmationToken).toBeTruthy();
  await expect(service.applyCloudflare(owner, "org-a", domain.id, proposed)).rejects.toBeInstanceOf(ConflictError);
  currentMx = "changed.example.com";
  await expect(service.applyCloudflare(owner, "org-a", domain.id, proposed, preview.confirmationToken, preview.expiresAt))
    .rejects.toBeInstanceOf(ConflictError);
  expect(writes).toBe(0);
  currentMx = "old.example.com";
  expect(await service.applyCloudflare(owner, "org-a", domain.id, proposed, preview.confirmationToken, preview.expiresAt))
    .toEqual({ applied: 1 });
  expect(writes).toBe(1);
});

test("inboxes enforce tenant membership, address uniqueness, rules and durable deletion", async () => {
  const { db } = connection;
  const inbox = await inboxService.create(owner, "org-a", { email: "MAILBOX@example.com" });
  const second = await inboxService.create(otherOwner, "org-b", { email: "second@example.com" });
  expect(inbox.email).toBe("mailbox@example.com");
  await expect(inboxService.get(otherOwner, inbox.id)).rejects.toBeInstanceOf(ForbiddenError);
  await expect(inboxService.setMember(owner, inbox.id, { userId: "b-owner", permission: "manage" })).rejects.toBeInstanceOf(NotFoundError);
  expect(await inboxService.list(mailboxMember)).toEqual([]);
  await inboxService.setMember(owner, inbox.id, { userId: "a-member", permission: "read" });
  expect((await inboxService.list(mailboxMember)).map(({ id }) => id)).toEqual([inbox.id]);
  await expect(inboxService.addAlias(mailboxMember, inbox.id, { email: "alias@example.com" })).rejects.toBeInstanceOf(ForbiddenError);
  const alias = await inboxService.addAlias(owner, inbox.id, { email: "Alias@example.com" });
  await expect(inboxService.create(owner, "org-a", { email: "ALIAS@example.com" })).rejects.toBeInstanceOf(ConflictError);
  await expect(inboxService.create(otherOwner, "org-b", { email: "ALIAS@example.com" })).resolves.toMatchObject({
    organizationId: "org-b", email: "alias@example.com",
  });
  await expect(inboxService.removeAlias(otherOwner, second.id, alias.id)).rejects.toBeInstanceOf(NotFoundError);
  await inboxService.removeAlias(owner, inbox.id, alias.id);

  await inboxService.addAccessRule(owner, inbox.id, { action: "allow", operation: "send", pattern: "*@partner.example.com" });
  await inboxService.addAccessRule(owner, inbox.id, { action: "block", operation: "send", pattern: "bad@partner.example.com" });
  const rules = await inboxService.listAccessRules(owner, inbox.id);
  expect(isInboxAddressAllowed(rules, "send", "good@PARTNER.example.com")).toBe(true);
  expect(isInboxAddressAllowed(rules, "send", "bad@partner.example.com")).toBe(false);
  expect(isInboxAddressAllowed(rules, "send", "another@example.com")).toBe(false);
  expect(isInboxAddressAllowed(rules, "reply", "another@example.com")).toBe(true);

  await db.insert(labels).values({ id: "foreign-label", inboxId: second.id, name: "Foreign" });
  await expect(inboxService.addAutomationRule(owner, inbox.id, {
    action: "label", name: "Forbidden label", options: { labelId: "foreign-label" },
  })).rejects.toBeInstanceOf(NotFoundError);
  const rule = await inboxService.addAutomationRule(owner, inbox.id, { action: "filter", name: "Archive", options: { archive: true } });
  expect((await inboxService.updateAutomationRule(owner, inbox.id, rule.id, {
    action: "filter", name: "Read and archive", options: { archive: true, read: true },
  })).options).toEqual({ archive: true, read: true });

  await db.insert(threads).values({ id: "purge-thread", organizationId: "org-a", inboxId: inbox.id });
  await db.insert(messages).values({
    organizationId: "org-a", inboxId: inbox.id, threadId: "purge-thread",
    rawStorageKey: "raw/purge-message.eml", fromAddress: "sender@example.com", direction: "inbound", status: "received",
  });
  await inboxService.remove(owner, inbox.id);
  expect(await inboxService.list(mailboxMember)).toEqual([]);
  expect(await db.select({ payload: backgroundJobs.payload }).from(backgroundJobs)
    .where(eq(backgroundJobs.idempotencyKey, "raw/purge-message.eml")))
    .toEqual([{ payload: { key: "raw/purge-message.eml" } }]);
});

test("a verified domain's owner can use addresses already reserved in other organizations", async () => {
  const external = await inboxService.create(otherOwner, "org-b", { email: "preclaim@example.com" });
  await inboxService.addAlias(otherOwner, external.id, { email: "support@address-ownership.example.com" });
  await inboxService.create(otherOwner, "org-b", { email: "sales@address-ownership.example.com" });
  await connection.db.insert(domains).values({
    id: "address-domain", organizationId: "org-a", name: "address-ownership.example.com", status: "verified",
  });

  const owned = await inboxService.create(owner, "org-a", { email: "support@address-ownership.example.com" });
  await expect(inboxService.addAlias(owner, owned.id, { email: "sales@address-ownership.example.com" }))
    .resolves.toMatchObject({ inboxId: owned.id });
  await expect(inboxService.create(otherOwner, "org-b", { email: "another@address-ownership.example.com" }))
    .rejects.toBeInstanceOf(ForbiddenError);
  await expect(inboxService.addAlias(otherOwner, external.id, { email: "another@address-ownership.example.com" }))
    .rejects.toBeInstanceOf(ForbiddenError);
  await expect(inboxService.update(otherOwner, external.id, { email: "another@address-ownership.example.com" }))
    .rejects.toBeInstanceOf(ForbiddenError);
});

test("only one active inbox can use a polling connection", async () => {
  await connection.db.insert(providerConnections).values({
    id: "single-mailbox-connection", organizationId: "org-a", direction: "inbound", driver: "pop3",
    name: "Mailbox assignment", encryptedConfig: { encrypted: "fixture" },
  });
  const inboundProviderId = "single-mailbox-connection";
  const attempts = await Promise.allSettled([
    inboxService.create(owner, "org-a", { email: "first-polling-inbox@example.com", inboundProviderId }),
    inboxService.create(owner, "org-a", { email: "second-polling-inbox@example.com", inboundProviderId }),
  ]);
  const active = attempts.find((result) => result.status === "fulfilled")?.value;
  expect(active).toBeDefined();
  expect(attempts.find((result) => result.status === "rejected")?.reason).toBeInstanceOf(ConflictError);
  const inactive = await inboxService.create(owner, "org-a", { email: "inactive-polling-inbox@example.com", inboundProviderId, active: false });
  await expect(inboxService.update(owner, inactive.id, { active: true })).rejects.toBeInstanceOf(ConflictError);
  await inboxService.update(owner, active!.id, { active: false });
  await expect(inboxService.update(owner, inactive.id, { active: true })).resolves.toMatchObject({ active: true });
});

test("metrics distinguish recipients, attempts, provider acceptance and known outcomes", async () => {
  const { db } = connection;
  const now = new Date("2026-03-07T02:10:00Z");
  const prior = new Date("2026-03-06T03:10:00Z");
  await db.insert(domains).values({ id: "metrics-domain", organizationId: "org-a", name: "metrics.example.com", status: "verified" });
  await db.insert(providerConnections).values([
    { id: "metrics-webhook", organizationId: "org-a", direction: "outbound", driver: "resend", name: "Webhook",
      encryptedConfig: { encrypted: "fixture" }, capabilities: { supportsDeliveryEvents: true, supportsComplaintEvents: true } },
    { id: "metrics-smtp", organizationId: "org-a", direction: "outbound", driver: "smtp", name: "SMTP",
      encryptedConfig: { encrypted: "fixture" } },
    { id: "metrics-imap", organizationId: "org-a", direction: "inbound", driver: "imap", name: "IMAP",
      encryptedConfig: { encrypted: "fixture" } },
  ]);
  await db.insert(inboxes).values({
    id: "metrics-inbox", organizationId: "org-a", domainId: "metrics-domain", email: "inbox@metrics.example.com",
    outboundProviderId: "metrics-smtp", inboundProviderId: "metrics-imap",
  });
  await db.insert(threads).values({ id: "metrics-thread", organizationId: "org-a", inboxId: "metrics-inbox" });
  const base = { organizationId: "org-a", inboxId: "metrics-inbox", threadId: "metrics-thread", fromAddress: "inbox@metrics.example.com" };
  await db.insert(messages).values([
    { ...base, id: "send-tracked", rawStorageKey: "metrics/tracked.eml", status: "sent", direction: "outbound", messageAt: now },
    { ...base, id: "send-smtp", rawStorageKey: "metrics/smtp.eml", status: "sent", direction: "outbound", messageAt: now },
    { ...base, id: "queued", rawStorageKey: "metrics/queued.eml", status: "queued", direction: "outbound", messageAt: now },
    { ...base, id: "scheduled", rawStorageKey: "metrics/scheduled.eml", status: "queued", direction: "outbound", messageAt: now },
    { ...base, id: "received", rawStorageKey: "metrics/received.eml", status: "received", direction: "inbound", messageAt: now,
      inboundProviderConnectionId: "metrics-imap" },
    { ...base, id: "prior", rawStorageKey: "metrics/prior.eml", status: "sent", direction: "outbound", messageAt: prior },
  ]);
  const tracked = ["accepted@example.com", "bounced@example.com", "deferred@example.com"] as const;
  await db.insert(messageRecipients).values([
    ...tracked.map((email) => ({ messageId: "send-tracked", email, kind: "to" as const })),
    { messageId: "send-tracked", email: "ACCEPTED@example.com", kind: "cc" },
    { messageId: "send-smtp", email: "smtp@example.com", kind: "to" },
  ]);
  const attempt = { organizationId: "org-a", inboxId: "metrics-inbox", attemptNumber: 1, createdAt: now };
  await db.insert(outboundAttempts).values([
    { ...attempt, id: "attempt-old", messageId: "send-tracked", providerConnectionId: "metrics-webhook",
      idempotencyKey: "tracked", status: "failed" },
    { ...attempt, id: "attempt-tracked", messageId: "send-tracked", providerConnectionId: "metrics-webhook",
      idempotencyKey: "tracked", attemptNumber: 2, status: "accepted", providerMessageId: "external-tracked" },
    { ...attempt, id: "attempt-smtp", messageId: "send-smtp", providerConnectionId: "metrics-smtp",
      idempotencyKey: "smtp", status: "accepted" },
    { ...attempt, id: "attempt-prior", messageId: "prior", providerConnectionId: "metrics-smtp",
      idempotencyKey: "prior", status: "accepted", createdAt: prior },
  ]);
  const event = { providerConnectionId: "metrics-webhook", outboundAttemptId: "attempt-tracked", occurredAt: now };
  await db.insert(deliveryEvents).values([
    ...tracked.map((recipientAddress, index) => ({ ...event, providerEventId: `accepted-${index}`, recipientAddress, status: "accepted" as const })),
    { ...event, outboundAttemptId: null, providerMessageId: "external-tracked", providerEventId: "delivered",
      recipientAddress: tracked[0], status: "delivered" },
    { ...event, providerEventId: "bounced", recipientAddress: tracked[1], status: "bounced" },
    { ...event, providerEventId: "deferred", recipientAddress: tracked[2], status: "deferred", occurredAt: new Date(now.getTime() + 1000) },
    { ...event, providerEventId: "complained", recipientAddress: tracked[0], status: "complained" },
    { ...event, providerEventId: "late-deferred", recipientAddress: tracked[0].toUpperCase(),
      status: "deferred", occurredAt: new Date(now.getTime() + 1000) },
    { ...event, providerConnectionId: "metrics-smtp", outboundAttemptId: "attempt-smtp", providerEventId: "smtp-accepted",
      recipientAddress: "smtp@example.com", status: "accepted" },
  ]);
  await db.insert(drafts).values({ id: "scheduled-draft", inboxId: "metrics-inbox", subject: "Scheduled" });
  await db.insert(scheduledMessages).values({
    inboxId: "metrics-inbox", draftId: "scheduled-draft", messageId: "scheduled", idempotencyKey: "scheduled",
    createdAt: now, scheduledAt: new Date("2026-03-08T02:10:00Z"),
  });
  const service = new MetricsService(db, authz);
  expect(await service.reconcile()).toBe(1);
  expect(await service.reconcile()).toBe(0);
  const query = { from: "2026-03-07T00:00:00Z", to: "2026-03-08T00:00:00Z" };
  const { totals, availability, breakdowns, series, comparison } = await service.overview(owner, "org-a", query);
  expect(totals).toEqual({
    uniqueOutboundMessages: 2, totalRecipients: 4, submissionAttempts: 3, acceptedCount: 4,
    deliveredCount: 1, bouncedCount: 1, complainedCount: 1, deferredCount: 1, failedCount: 0,
    unknownCount: 1, deliveryRate: 0.5, complaintRate: 1, inboundCount: 1, scheduledCount: 1, queuedCount: 1,
  });
  expect(availability).toEqual({ delivery: true, complaints: true });
  expect(series).toHaveLength(24);
  expect(comparison.totals.uniqueOutboundMessages).toBe(1);
  expect(breakdowns.inbox[0]?.id).toBe("metrics-inbox");
  expect(breakdowns.domain[0]?.id).toBe("metrics-domain");
  expect(breakdowns.provider.find(({ id }) => id === "metrics-imap")?.totals.inboundCount).toBe(1);
  expect(breakdowns.provider.find(({ id }) => id === "metrics-smtp")?.totals.deliveryRate).toBeNull();
  const summary = await service.overview(owner, "org-a", query, "summary");
  expect(summary).toMatchObject({ totals, comparison, series: [], breakdowns: { provider: [] } });
  expect((await service.overview(owner, "org-a", query, "series")).series).toEqual(series);
  expect((await service.overview(owner, "org-a", query, "breakdowns")).breakdowns).toEqual(breakdowns);
  const includesDueTime = await service.overview(owner, "org-a", { ...query, to: "2026-03-09T00:00:00Z" });
  expect(includesDueTime.totals).toMatchObject({ scheduledCount: 1, queuedCount: 1 });
  expect((await service.overview(mailboxMember, "org-a", query)).totals.uniqueOutboundMessages).toBe(0);
  await expect(service.overview(otherOwner, "org-a", query)).rejects.toBeInstanceOf(ForbiddenError);
});
