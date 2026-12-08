import { afterAll, beforeAll, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import {
  backgroundJobs, createDbClient, deliveryEvents, domains, drafts, inboxes, labels, member,
  messageRecipients, messages, organization, outboundAttempts, providerConnections, runMigrations,
  scheduledMessages, threads, user, type DbClient,
} from "@openagentinbox/db";
import { CloudflareDnsService, createInboundProvider, createOutboundProvider, type ProviderFetch } from "@openagentinbox/providers";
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
  await db.insert(domains).values({ id: "disposable-domain", organizationId: org.id, name: "disposable.example", status: "verified" });
  const inbox = await inboxService.create(owner, org.id, { domainId: "disposable-domain", localPart: "disposable" });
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

test("provider management encrypts credentials and tests each complete capability", async () => {
  const checked: string[] = [];
  const service = new ProviderService(connection.db, authz, {
    encryptionKey: "ab".repeat(32),
    createInbound(_, fields) {
      return { async testConnection() { checked.push(fields.apiKey!); } };
    },
    createOutbound(_, fields) {
      return { async testConnection() { checked.push(fields.apiKey!); } };
    },
  });
  const config = {
    driver: "resend" as const, name: "Private Resend",
    fields: { apiKey: "org-resend-key", webhookSecret: `whsec_${Buffer.alloc(32, 1).toString("base64")}` },
  };
  const provider = await service.create(owner, "org-a", config);
  expect(provider.fields).toEqual({});
  expect(provider.configuredSecretFields).toEqual(["apiKey", "webhookSecret"]);
  expect(provider.capabilities).toMatchObject({ receive: true, send: true, deliveryEvents: true });
  expect(JSON.stringify(provider)).not.toContain("org-resend-key");
  const [stored] = await connection.db.select().from(providerConnections).where(eq(providerConnections.id, provider.id));
  expect(stored?.encryptedConfig.encrypted).toStartWith("v1:");
  expect(JSON.stringify(stored)).not.toContain("org-resend-key");
  expect((await service.getRuntimeConnection("org-a", provider.id, "send")).fields.apiKey).toBe("org-resend-key");
  expect((await service.getRuntimeConnection("org-a", provider.id, "receive")).fields.webhookSecret).toBe(config.fields.webhookSecret);
  await expect(service.get(otherOwner, "org-b", provider.id)).rejects.toBeInstanceOf(NotFoundError);
  await expect(service.list(mailboxMember, "org-a")).rejects.toBeInstanceOf(ForbiddenError);
  await expect(service.create(owner, "org-a", {
    driver: "ses", name: "Ambient credentials", fields: { region: "us-east-1" },
  })).rejects.toBeInstanceOf(ValidationError);

  expect(await service.testConnection(owner, "org-a", {}, provider.id)).toEqual({ status: "passed" });
  expect(checked).toEqual(["org-resend-key", "org-resend-key"]);
  expect((await service.get(owner, "org-a", provider.id)).health).toBe("healthy");
  const edited = await service.update(owner, "org-a", provider.id, { fields: { apiKey: "rotated-org-key" }, enabled: false });
  expect(edited.health).toBe("unknown");
  expect(JSON.stringify(edited)).not.toContain("rotated-org-key");
  await expect(service.getRuntimeConnection("org-a", provider.id, "send")).rejects.toBeInstanceOf(NotFoundError);
});

test("Cloudflare connection checks report each failed capability and preserve webhook-only availability", async () => {
  const requests: string[] = [];
  let receiveAllowed = true;
  let sendAllowed = false;
  const fetch: ProviderFetch = async (input) => {
    const path = new URL(input).pathname;
    requests.push(path);
    expect(path).toMatch(/^\/client\/v4\/accounts\/test-account\/(workers\/scripts\/mail-worker\/settings|email\/sending\/suppressions)$/);
    const allowed = path.includes("/workers/") ? receiveAllowed : sendAllowed;
    return Response.json({ success: allowed, result: {} }, { status: allowed ? 200 : 403 });
  };
  const service = new ProviderService(connection.db, authz, {
    createInbound: (driver, fields) => createInboundProvider(driver, fields, { fetch }),
    createOutbound: (driver, fields) => createOutboundProvider(driver, fields, { fetch }),
  });
  const account = { accountId: "test-account", apiToken: "test-cloudflare-api-token" };
  const webhook = { webhookSecret: "test-cloudflare-webhook-secret".repeat(2), workerName: "mail-worker" };
  const check = (fields: Record<string, string>) => service.testConnection(owner, "org-a", { driver: "cloudflare", fields });

  expect(await check({ ...account, ...webhook })).toEqual({ status: "failed", failed: ["send"] });
  expect(requests.map((path) => path.includes("/workers/")).sort()).toEqual([false, true]);
  receiveAllowed = false;
  expect(await check({ ...account, ...webhook })).toEqual({ status: "failed", failed: ["receive", "send"] });
  sendAllowed = true;
  expect(await check({ ...account, ...webhook })).toEqual({ status: "failed", failed: ["receive"] });
  receiveAllowed = true;
  expect(await check({ ...account, ...webhook })).toEqual({ status: "passed" });
  requests.length = 0;
  expect(await check(webhook)).toEqual({ status: "unavailable" });
  expect(requests).toEqual([]);
  expect(await check(account)).toEqual({ status: "passed" });
  expect(requests).toEqual(["/client/v4/accounts/test-account/email/sending/suppressions"]);
});

test("providers preserve linked capabilities and cannot be archived while a domain uses them", async () => {
  const { db } = connection;
  const service = new ProviderService(db, authz, { encryptionKey: "ab".repeat(32) });
  const settings = {
    driver: "cloudflare" as const, name: "Cloudflare connection",
    fields: { accountId: "acct", apiToken: "token", webhookSecret: "long-signed-webhook-secret-for-testing" },
  };
  const provider = await service.create(owner, "org-a", settings);
  await expect(service.create(owner, "org-a", settings)).rejects.toBeInstanceOf(ConflictError);
  await expect(service.create(otherOwner, "org-b", settings)).resolves.toMatchObject({ organizationId: "org-b" });
  await db.insert(domains).values({
    id: "provider-archive-domain", name: "provider-archive.example.com", organizationId: "org-a",
    receiveProviderId: provider.id, sendProviderId: provider.id,
  });
  const linked = await service.get(owner, "org-a", provider.id);
  expect(linked.domains).toEqual((["receive", "send"] as const).map((role) => ({
    id: "provider-archive-domain", name: "provider-archive.example.com", role,
  })));
  await expect(service.update(owner, "org-a", provider.id, { fields: { webhookSecret: "" } })).rejects.toBeInstanceOf(ValidationError);
  await expect(service.update(owner, "org-a", provider.id, { fields: { apiToken: "" } })).rejects.toBeInstanceOf(ValidationError);
  await expect(service.remove(owner, "org-a", provider.id)).rejects.toThrow("Provider is used by a domain");
  await db.update(domains).set({ receiveProviderId: null, sendProviderId: null }).where(eq(domains.id, "provider-archive-domain"));
  await service.remove(owner, "org-a", provider.id);
  expect((await service.list(owner, "org-a")).some(({ id }) => id === provider.id)).toBe(false);
  await expect(service.update(owner, "org-a", provider.id, { enabled: true })).rejects.toBeInstanceOf(NotFoundError);
  await expect(service.getRuntimeConnection("org-a", provider.id, "receive")).rejects.toBeInstanceOf(NotFoundError);
  const [archived] = await db.select().from(providerConnections).where(eq(providerConnections.id, provider.id));
  expect(archived).toMatchObject({ archivedAt: expect.any(Date), enabled: false });
  await expect(service.create(owner, "org-a", settings)).resolves.toMatchObject({ name: provider.name });
});

test("delegated inbox managers can list only verified domain options in their organization", async () => {
  const { db } = connection;
  const service = new DomainService(db, authz);
  const org = await new OrganizationService(db, authz).create(owner, { name: "Domain Options", slug: "domain-options" });
  const manager = { credential: "session", userId: "domain-options-manager", scopes: [] } satisfies ActorContext;
  await db.insert(user).values({ id: manager.userId, name: "Inbox Manager", email: "options-manager@example.com" });
  await db.insert(member).values({
    id: "domain-options-member", organizationId: org.id, userId: manager.userId, role: "member",
  });
  await db.insert(domains).values([
    { id: "options-verified", organizationId: org.id, name: "verified-options.example", status: "verified" },
    { id: "options-pending", organizationId: org.id, name: "pending-options.example", status: "pending" },
    { id: "options-failed", organizationId: org.id, name: "failed-options.example", status: "failed" },
    { id: "options-foreign", organizationId: "org-b", name: "foreign-options.example", status: "verified" },
  ]);
  const inbox = await inboxService.create(owner, org.id, { domainId: "options-verified", localPart: "support" });
  await inboxService.setMember(owner, inbox.id, { userId: manager.userId, permission: "manage" });

  await expect(service.list(manager, org.id)).rejects.toBeInstanceOf(ForbiddenError);
  expect(await service.listVerifiedDomainOptions(manager, org.id))
    .toEqual([{ id: "options-verified", name: "verified-options.example" }]);
  await expect(service.listVerifiedDomainOptions(otherOwner, org.id)).rejects.toBeInstanceOf(ForbiddenError);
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
    cloudflare: async () => cloudflare,
    dns: { async resolveTxt() { return proof; }, async resolveMx() { return []; } },
  });
  const domain = await service.create(owner, "org-a", { name: "cloudflare.example.com" });
  const ownership = domain.dnsRecords.find(({ type }) => type === "TXT");
  if (!ownership) throw new Error("Missing ownership record");
  const proposed = [{ type: "MX" as const, name: "@", content: "new.example.com", priority: 10 }];
  expect(await service.previewCloudflare(owner, "org-a", domain.id, proposed)).toMatchObject({ requiresConfirmation: true });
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
  const spf = [{ type: "TXT" as const, name: "@", content: "v=spf1 include:example.net ~all" }];
  const spfPreview = await service.previewCloudflare(owner, "org-a", domain.id, spf);
  expect(spfPreview.requiresConfirmation).toBe(true);
  await expect(service.applyCloudflare(owner, "org-a", domain.id, spf)).rejects.toBeInstanceOf(ConflictError);
  await expect(service.applyCloudflare(owner, "org-a", domain.id, spf, preview.confirmationToken, preview.expiresAt))
    .rejects.toBeInstanceOf(ConflictError);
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
  await db.insert(domains).values([
    { id: "inbox-domain-a", organizationId: "org-a", name: "inbox-a.example", status: "verified" },
    { id: "inbox-domain-b", organizationId: "org-b", name: "inbox-b.example", status: "verified" },
  ]);
  const inbox = await inboxService.create(owner, "org-a", { domainId: "inbox-domain-a", localPart: "MAILBOX" });
  const second = await inboxService.create(otherOwner, "org-b", { domainId: "inbox-domain-b", localPart: "second" });
  expect(inbox.email).toBe("mailbox@inbox-a.example");
  await expect(inboxService.get(otherOwner, inbox.id)).rejects.toBeInstanceOf(ForbiddenError);
  await expect(inboxService.setMember(owner, inbox.id, { userId: "b-owner", permission: "manage" })).rejects.toBeInstanceOf(NotFoundError);
  expect(await inboxService.list(mailboxMember)).toEqual([]);
  await inboxService.setMember(owner, inbox.id, { userId: "a-member", permission: "read" });
  expect((await inboxService.list(mailboxMember)).map(({ id }) => id)).toEqual([inbox.id]);
  await expect(inboxService.addAlias(mailboxMember, inbox.id, { domainId: "inbox-domain-a", localPart: "alias" })).rejects.toBeInstanceOf(ForbiddenError);
  const alias = await inboxService.addAlias(owner, inbox.id, { domainId: "inbox-domain-a", localPart: "Alias" });
  await expect(inboxService.create(owner, "org-a", { domainId: "inbox-domain-a", localPart: "ALIAS" })).rejects.toBeInstanceOf(ConflictError);
  await expect(inboxService.create(otherOwner, "org-b", { domainId: "inbox-domain-a", localPart: "ALIAS" }))
    .rejects.toThrow("Select a verified domain");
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

test("a foreign or unverified domain cannot be used for inbox or alias creation", async () => {
  const { db } = connection;
  await db.insert(domains).values([
    { id: "owned-addresses", organizationId: "org-a", name: "address-ownership.example.com", status: "verified" },
    { id: "pending-addresses", organizationId: "org-b", name: "address-ownership.example.com", status: "pending" },
  ]);
  const owned = await inboxService.create(owner, "org-a", { domainId: "owned-addresses", localPart: "support" });
  await expect(inboxService.addAlias(owner, owned.id, { domainId: "owned-addresses", localPart: "sales" }))
    .resolves.toMatchObject({ inboxId: owned.id, domainId: "owned-addresses" });
  for (const domainId of ["owned-addresses", "pending-addresses"]) {
    await expect(inboxService.create(otherOwner, "org-b", { domainId, localPart: "support" }))
      .rejects.toThrow("Select a verified domain");
  }
  await expect(inboxService.addAlias(owner, owned.id, { domainId: "pending-addresses", localPart: "help" }))
    .rejects.toThrow("Select a verified domain");
});

test("concurrent inbox and alias creation reserve one address", async () => {
  const mailbox = await inboxService.create(owner, "org-a", { domainId: "owned-addresses", localPart: "test" });
  const outcomes = await Promise.allSettled([
    inboxService.create(owner, "org-a", { domainId: "owned-addresses", localPart: "shared" }),
    inboxService.addAlias(owner, mailbox.id, { domainId: "owned-addresses", localPart: "SHARED" }),
  ]);
  expect(outcomes.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
  expect(outcomes.find((result) => result.status === "rejected")?.reason).toBeInstanceOf(ConflictError);
});

test("metrics distinguish recipients, attempts, provider acceptance and known outcomes", async () => {
  const { db } = connection;
  const now = new Date("2026-03-07T02:10:00Z");
  const prior = new Date("2026-03-06T03:10:00Z");
  await db.insert(providerConnections).values([
    { id: "metrics-webhook", organizationId: "org-a", driver: "resend", name: "Webhook",
      encryptedConfig: { encrypted: "fixture" }, capabilities: { send: true, deliveryEvents: true, supportsDeliveryEvents: true, supportsComplaintEvents: true } },
    { id: "metrics-acceptance", organizationId: "org-a", driver: "ses", name: "Acceptance",
      encryptedConfig: { encrypted: "fixture" } },
    { id: "metrics-receive", organizationId: "org-a", driver: "cloudflare", name: "Receiving",
      encryptedConfig: { encrypted: "fixture" } },
  ]);
  await db.insert(domains).values({
    id: "metrics-domain", organizationId: "org-a", name: "metrics.example.com", status: "verified",
    receiveProviderId: "metrics-receive", sendProviderId: "metrics-acceptance",
  });
  await db.insert(inboxes).values({
    id: "metrics-inbox", organizationId: "org-a", domainId: "metrics-domain", email: "inbox@metrics.example.com",
  });
  await db.insert(threads).values({ id: "metrics-thread", organizationId: "org-a", inboxId: "metrics-inbox" });
  const base = { organizationId: "org-a", inboxId: "metrics-inbox", threadId: "metrics-thread", fromAddress: "inbox@metrics.example.com" };
  await db.insert(messages).values([
    { ...base, id: "send-tracked", rawStorageKey: "metrics/tracked.eml", status: "sent", direction: "outbound", messageAt: now },
    { ...base, id: "send-acceptance", rawStorageKey: "metrics/acceptance.eml", status: "sent", direction: "outbound", messageAt: now },
    { ...base, id: "queued", rawStorageKey: "metrics/queued.eml", status: "queued", direction: "outbound", messageAt: now },
    { ...base, id: "scheduled", rawStorageKey: "metrics/scheduled.eml", status: "queued", direction: "outbound", messageAt: now },
    { ...base, id: "received", rawStorageKey: "metrics/received.eml", status: "received", direction: "inbound", messageAt: now,
      inboundProviderConnectionId: "metrics-receive" },
    { ...base, id: "prior", rawStorageKey: "metrics/prior.eml", status: "sent", direction: "outbound", messageAt: prior },
  ]);
  const tracked = ["accepted@example.com", "bounced@example.com", "deferred@example.com"] as const;
  await db.insert(messageRecipients).values([
    ...tracked.map((email) => ({ messageId: "send-tracked", email, kind: "to" as const })),
    { messageId: "send-tracked", email: "ACCEPTED@example.com", kind: "cc" },
    { messageId: "send-acceptance", email: "acceptance@example.com", kind: "to" },
  ]);
  const attempt = { organizationId: "org-a", inboxId: "metrics-inbox", attemptNumber: 1, createdAt: now };
  await db.insert(outboundAttempts).values([
    { ...attempt, id: "attempt-old", messageId: "send-tracked", providerConnectionId: "metrics-webhook",
      idempotencyKey: "tracked", status: "failed" },
    { ...attempt, id: "attempt-tracked", messageId: "send-tracked", providerConnectionId: "metrics-webhook",
      idempotencyKey: "tracked", attemptNumber: 2, status: "accepted", providerMessageId: "external-tracked" },
    { ...attempt, id: "attempt-acceptance", messageId: "send-acceptance", providerConnectionId: "metrics-acceptance",
      idempotencyKey: "acceptance", status: "accepted" },
    { ...attempt, id: "attempt-prior", messageId: "prior", providerConnectionId: "metrics-acceptance",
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
    { ...event, providerConnectionId: "metrics-acceptance", outboundAttemptId: "attempt-acceptance", providerEventId: "acceptance-accepted",
      recipientAddress: "acceptance@example.com", status: "accepted" },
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
  expect(breakdowns.provider.find(({ id }) => id === "metrics-receive")?.totals.inboundCount).toBe(1);
  expect(breakdowns.provider.find(({ id }) => id === "metrics-acceptance")?.totals.deliveryRate).toBeNull();
  const summary = await service.overview(owner, "org-a", query, "summary");
  expect(summary).toMatchObject({ totals, comparison, series: [], breakdowns: { provider: [] } });
  expect((await service.overview(owner, "org-a", query, "series")).series).toEqual(series);
  expect((await service.overview(owner, "org-a", query, "breakdowns")).breakdowns).toEqual(breakdowns);
  const includesDueTime = await service.overview(owner, "org-a", { ...query, to: "2026-03-09T00:00:00Z" });
  expect(includesDueTime.totals).toMatchObject({ scheduledCount: 1, queuedCount: 1 });
  expect((await service.overview(mailboxMember, "org-a", query)).totals.uniqueOutboundMessages).toBe(0);
  await expect(service.overview(otherOwner, "org-a", query)).rejects.toBeInstanceOf(ForbiddenError);

  await db.update(providerConnections).set({ capabilities: { send: true, deliveryEvents: false } })
    .where(eq(providerConnections.id, "metrics-webhook"));
  const historical = await service.overview(owner, "org-a", { ...query, providerId: "metrics-webhook" });
  expect(historical.breakdowns.provider).toMatchObject([{
    id: "metrics-webhook", availability: { delivery: true, complaints: true }, totals: { deliveryRate: 0.5, complaintRate: 1 },
  }]);
  await db.update(deliveryEvents).set({ occurredAt: new Date("2026-03-08T00:00:00Z") })
    .where(eq(deliveryEvents.providerEventId, "complained"));
  const withoutComplaintEvidence = await service.overview(owner, "org-a", { ...query, providerId: "metrics-webhook" });
  expect(withoutComplaintEvidence.availability).toEqual({ delivery: true, complaints: false });
  expect(withoutComplaintEvidence.totals.complainedCount).toBe(0);

  await db.update(deliveryEvents).set({ occurredAt: new Date("2026-03-08T00:01:00Z") })
    .where(eq(deliveryEvents.providerEventId, "delivered"));
  await db.update(deliveryEvents).set({ occurredAt: new Date("2026-03-06T23:59:00Z") })
    .where(eq(deliveryEvents.providerEventId, "bounced"));
  const withoutFinalEvidence = await service.overview(owner, "org-a", { ...query, providerId: "metrics-webhook" });
  expect(withoutFinalEvidence.totals).toMatchObject({
    acceptedCount: 3, deliveredCount: 0, bouncedCount: 0, complainedCount: 0, deliveryRate: null, complaintRate: null,
  });
  expect(withoutFinalEvidence.availability).toEqual({ delivery: false, complaints: false });
});
