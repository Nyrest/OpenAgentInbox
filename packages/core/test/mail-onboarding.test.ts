import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { createDbClient, domains, member, organization, providerConnections, runMigrations, user, type DbClient } from "@openagentinbox/db";
import { AwsSetupClient, createOutboundProvider, RESEND_WEBHOOK_EVENTS, type AwsCredentials, type LiveDnsResolver } from "@openagentinbox/providers";
import { ForbiddenError, ValidationError, type ActorContext } from "@openagentinbox/shared";
import { eq } from "drizzle-orm";
import { AuthzService } from "../src/authz";
import { DomainService } from "../src/domain-service";
import { DomainSetupService } from "../src/domain-setup";
import { MailOnboardingService } from "../src/mail-onboarding";
import { NotificationService } from "../src/notification-service";
import { ProviderService, providerWebhookUrl } from "../src/provider-service";
import { ProviderSetupService } from "../src/provider-setup";

const actor: ActorContext = { credential: "session", userId: "mail-onboarding-owner", scopes: [] };
const roles = { receive: true, send: true };
const encryptionKey = "ab".repeat(32);
const cloudflareToken = "cf-valid-token-abcdefghijklmn";
const resendKey = "re_valid_12345678";
const signingSecret = `whsec_${Buffer.alloc(24, 1).toString("base64")}`;
const awsInput = { driver: "ses", region: "us-east-1", accessKeyId: "AKIA0123456789ABCDEF",
  secretAccessKey: "secretKeyABCDEF1234567890", sessionToken: "temporary-session-token", roles } as const;
const origin = "https://mail.example.com";
const ns = new Map<string, string[]>();
const mx = new Map<string, string[]>();
const incomingDomains = new Map<string, unknown>();
const hooks = new Map<string, { id: string; events: string[]; endpoint: string }>();
const vendorCalls: string[] = [];
const awsCalls: string[] = [];
let resendFailure: { path: string; response: Response } | undefined;
let problem: "cfSending" | "cfPermission" | "resendWebhook" | "awsCredentials" | "awsPermission" | "awsProvisioning" | undefined;

const dns: LiveDnsResolver = {
  async resolveNs(name) { return ns.get(name) ?? []; },
  async resolveMx(name) { return (mx.get(name) ?? []).map((exchange) => ({ exchange, priority: 10 })); },
  async resolveTxt() { return []; },
  async resolveCname() { return []; },
};

async function fakeFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input);
  const method = init?.method ?? "GET";
  const auth = new Headers(init?.headers).get("authorization");
  const path = url.pathname.replace(/^\/client\/v4/, "");
  vendorCalls.push(`${method} ${path}`);
  if (url.hostname === "api.resend.com") {
    if (resendFailure?.path === method + " " + path) return resendFailure.response.clone();
    if (!auth?.startsWith("Bearer re_valid")) return Response.json({ message: "Invalid API key" }, { status: 401 });
    if (path === "/domains" && method === "GET") return Response.json({ data: [...incomingDomains.values()] });
    if (path === "/domains" && method === "POST") {
      const { name, capabilities } = JSON.parse(String(init?.body));
      const domain = { id: `rd-${incomingDomains.size + 1}`, name, capabilities, status: "not_started", records: [] };
      incomingDomains.set(domain.id, domain);
      return Response.json(domain);
    }
    if (path.startsWith("/domains/") && incomingDomains.has(path.split("/")[2]!)) {
      return Response.json(incomingDomains.get(path.split("/")[2]!));
    }
    if (path === "/webhooks" && method === "GET") return Response.json({ data: [...hooks.values()] });
    if (path === "/webhooks" && method === "POST") {
      if (problem === "resendWebhook") return Response.json({ message: `Failed with ${resendKey}` }, { status: 503 });
      const { endpoint, events } = JSON.parse(String(init?.body));
      const id = `hook-${hooks.size + 1}`;
      hooks.set(id, { id, endpoint, events });
      return Response.json({ id, signing_secret: signingSecret });
    }
    const webhook = hooks.get(path.split("/")[2]!);
    if (webhook) return Response.json({ ...webhook, signing_secret: signingSecret });
  }
  if (url.hostname === "api.cloudflare.com") {
    const cloudflare = (result: unknown) => Response.json({ success: true, result });
    const forbidden = () => Response.json({ success: false, errors: [{ code: 10000, message: "Permission denied" }] }, { status: 403 });
    if (!auth?.startsWith(`Bearer ${cloudflareToken}`)) return forbidden();
    if (path === "/user/tokens/verify") return cloudflare({ status: "active" });
    if (path === "/accounts/account-1/workers/scripts") return cloudflare([]);
    if (path === "/accounts/account-1/email/sending/limits") return problem === "cfSending" ? forbidden() : cloudflare({});
    if (path === "/zones") return cloudflare([{ id: "zone-1", name: "example.com", status: "active", account: { id: "account-1" } }]);
    if (path === "/accounts") return cloudflare([{ id: "account-1", name: "Example Cloud" }, { id: "account-2", name: "Second" }]);
    if (path === "/zones/zone-1/email/routing") return cloudflare({ enabled: false });
    if (path === "/zones/zone-1/email/routing/dns") return cloudflare([
      { type: "MX", name: "@", content: "route5.mx.cloudflare.net", priority: 10 },
    ]);
    if (path === "/zones/zone-1/email/routing/rules/catch_all") return cloudflare({ enabled: false, actions: [] });
    if (path.endsWith("/email/sending/subdomains")) return problem === "cfPermission" ? forbidden() : cloudflare([]);
    if (path.startsWith("/accounts/account-1/workers/scripts/") && method === "PUT") return cloudflare({});
    if (path.startsWith("/zones/zone-1/")) return cloudflare([]);
  }
  throw new Error(`Unexpected vendor call ${method} ${path}`);
}

function createAwsClient(credentials: AwsCredentials) {
  const client = { async send(command: unknown) {
    const aws = command as { input: { Name?: string }; constructor: { name: string } };
    const name = aws.constructor.name;
    awsCalls.push(name);
    if (name === "GetAccountCommand") {
      if (problem === "awsCredentials" || problem === "awsPermission") {
        throw Object.assign(new Error("AWS denied the request"), {
          name: problem === "awsCredentials" ? "UnrecognizedClientException" : "AccessDeniedException",
          $metadata: { httpStatusCode: 403 },
        });
      }
      return { SendingEnabled: true, ProductionAccessEnabled: true };
    }
    if (name === "CreateTopicCommand") {
      if (problem === "awsProvisioning") throw new Error(`Failed to call vendor using ${" ".repeat(260)}${credentials.secretAccessKey}`);
      return { TopicArn: `arn:aws:sns:${credentials.region}:123456789012:${aws.input.Name}` };
    }
    return {};
  } };
  return new AwsSetupClient(credentials, { ses: client, sesv2: client, s3: client, sns: client });
}

let database: DbClient;
let providers: ProviderService;
let providerSetup: ProviderSetupService;
let domainSetup: DomainSetupService;
let service: MailOnboardingService;
let publicOrigin: string;
let nextOrg = 0;

beforeAll(async () => {
  database = createDbClient({ pglite: new PGlite() });
  await runMigrations(database.db);
  const { db } = database;
  await db.insert(user).values({ id: actor.userId!, name: "Mail Owner", email: "mail-owner@example.com" });
  const authz = new AuthzService(db, {
    async verifySession() { return null; }, async verifyApiKey() { return null; }, async verifyOAuthToken() { return null; },
  });
  providers = new ProviderService(db, authz, { encryptionKey, cloudflareFetch: fakeFetch,
    createOutbound: (driver, fields) => createOutboundProvider(driver, fields, { fetch: fakeFetch }),
  });
  const domains = new DomainService(db, authz, { dns });
  domainSetup = new DomainSetupService(db, authz, providers, domains, { confirmationSecret: encryptionKey, encryptionKey, fetch: fakeFetch, dns });
  providerSetup = new ProviderSetupService(authz, providers, { cloudflareFetch: fakeFetch, publicOrigin: async () => publicOrigin });
  service = new MailOnboardingService(db, authz, providers, providerSetup, domains, domainSetup,
    new NotificationService(db, authz), { async send() { throw new Error("Unexpected test delivery"); } },
    { publicOrigin: async () => publicOrigin, fetch: fakeFetch, dns, createAwsClient });
});

beforeEach(() => {
  publicOrigin = origin;
  problem = undefined;
  resendFailure = undefined;
  ns.clear();
  mx.clear();
  hooks.clear();
  incomingDomains.clear();
  vendorCalls.length = 0;
  awsCalls.length = 0;
});

afterAll(async () => { await database?.close(); });

async function createOrg() {
  const id = `mail-onboarding-${++nextOrg}`;
  await database.db.insert(organization).values({ id, name: id, slug: id });
  await database.db.insert(member).values({ id, organizationId: id, userId: actor.userId!, role: "owner" });
  return id;
}

test("detects DNS and existing mail, normalizes the name and recommends providers", async () => {
  const org = await createOrg();
  ns.set("cloud.example", ["serena.ns.cloudflare.com."]);
  ns.set("other.example", ["ns1.domaincontrol.com"]);
  mx.set("other.example", ["aspmx.l.google.com."]);
  expect(await service.detect(actor, org, { domain: " Cloud.Example. " })).toMatchObject({
    domain: "cloud.example", dnsHost: { id: "cloudflare" }, mailHost: null, hasExistingMail: false,
    suggestedSubdomain: "agents.cloud.example", recommendation: "cloudflare",
  });
  expect(await service.detect(actor, org, { domain: "other.example" })).toMatchObject({
    dnsHost: { id: "godaddy" }, mailHost: { id: "google" }, hasExistingMail: true,
    suggestedSubdomain: "agents.other.example", recommendation: "resend",
  });
  await expect(service.detect(actor, org, { domain: "invalid..example" })).rejects.toBeInstanceOf(ValidationError);
  await expect(service.detect(actor, org, { domain: "example.com/path" })).rejects.toBeInstanceOf(ValidationError);
  await expect(service.detect({ ...actor, organizationId: "another-organization" }, org, { domain: "other.example" })).rejects.toBeInstanceOf(ForbiddenError);
});

test.each([".", ""])("detects a null MX exchange (%j) as no existing mail", async (exchange) => {
  const org = await createOrg();
  const domain = "no-mail.example";
  mx.set(domain, [exchange]);
  expect(await service.detect(actor, org, { domain })).toMatchObject({ hasExistingMail: false, mailHost: null });
});

test("recommends the sole dual-capability connection and reuses a prepared domain", async () => {
  const org = await createOrg();
  const connection = await providers.create(actor, org, { driver: "resend", name: "Resend", fields: { apiKey: resendKey, webhookSecret: signingSecret } });
  ns.set("cloud.example", ["serena.ns.cloudflare.com"]);
  const started = await service.start(actor, org, { domain: "CLOUD.example", providerId: connection.id });
  mx.set("cloud.example", ["inbound.us-east-1.rmta.net"]);
  expect(await service.detect(actor, org, { domain: "cloud.example" })).toMatchObject({
    existingDomainId: started.domain.id, hasExistingMail: true,
    connections: [{ id: connection.id, canManageZone: false }], recommendation: "resend",
  });
  const reused = await service.start(actor, org, { domain: "cloud.example.", providerId: connection.id });
  expect(reused.domain.id).toBe(started.domain.id);
  expect(reused.services.receiving?.id).toBe(connection.id);
  expect(reused.services.sending?.id).toBe(connection.id);
  await expect(service.start(actor, org, { domain: "new.example", providerId: "" })).rejects.toBeInstanceOf(ValidationError);
});

test("compares every live MX with the linked SES receiving region for this workspace and domain", async () => {
  const org = await createOrg();
  const linked = await service.connectAccount(actor, org, awsInput);
  if (!linked.ok) throw new Error("Expected SES connection");
  const domain = "ses-mail.example";
  await database.db.insert(domains).values({ name: domain, organizationId: org, receiveProviderId: linked.connection.id });
  awsCalls.length = 0;
  mx.set(domain, ["inbound-smtp.eu-west-1.amazonaws.com"]);
  expect((await service.detect(actor, org, { domain })).hasExistingMail).toBe(true);
  mx.set(domain, ["INBOUND-SMTP.US-EAST-1.AMAZONAWS.COM."]);
  expect((await service.detect(actor, org, { domain })).hasExistingMail).toBe(false);
  expect((await service.detect(actor, await createOrg(), { domain })).hasExistingMail).toBe(true);
  mx.get(domain)!.push("inbound-smtp.eu-west-1.amazonaws.com");
  expect((await service.detect(actor, org, { domain })).hasExistingMail).toBe(true);
  expect(awsCalls).toEqual([]);
});

test("checks the receiving domain in the linked Resend account before recognizing its apex MX", async () => {
  const org = await createOrg();
  const linked = await providers.create(actor, org, { driver: "resend", name: "Resend",
    fields: { apiKey: resendKey, webhookSecret: signingSecret } });
  const domain = "resend-mail.example";
  await database.db.insert(domains).values({ name: domain, organizationId: org, receiveProviderId: linked.id });
  const exchange = "inbound.us-east-1.rmta.net";
  mx.set(domain, [exchange]);
  expect((await service.detect(actor, org, { domain })).hasExistingMail).toBe(true);
  incomingDomains.set("r1", { id: "r1", name: domain, capabilities: { receiving: "enabled" },
    records: [{ type: "MX", name: "@", value: exchange }, { type: "MX", name: "send", value: "feedback.example" }] });
  expect((await service.detect(actor, org, { domain })).hasExistingMail).toBe(false);
  mx.set(domain, ["feedback.example"]);
  expect((await service.detect(actor, org, { domain })).hasExistingMail).toBe(true);
  expect(vendorCalls.every((call) => call.startsWith("GET "))).toBe(true);
});

test("connects Cloudflare using a parent zone, reuses the account, and checks zone access", async () => {
  const org = await createOrg();
  const input = { driver: "cloudflare", apiToken: cloudflareToken, domain: "agents.example.com", roles } as const;
  const first = await service.connectAccount(actor, org, input);
  expect(first).toMatchObject({ ok: true, reused: false, connection: { name: "Cloudflare · Example Cloud", capabilities: { receive: true, send: true } },
    steps: [{ id: "worker", status: "done" }] });
  if (!first.ok) throw new Error("Expected a Cloudflare connection");
  const replacement = `${cloudflareToken}-new`;
  const again = await service.connectAccount(actor, org, { ...input, apiToken: replacement });
  expect(again).toMatchObject({ ok: true, reused: true, connection: { id: first.connection.id } });
  expect(vendorCalls).not.toContain("POST /zones/zone-1/email/sending/subdomains");
  expect(JSON.stringify(again)).not.toContain(replacement);
  expect((await providers.readStoredFields(actor, org, first.connection.id)).fields.apiToken).toBe(replacement);
  expect(await service.detect(actor, org, { domain: input.domain })).toMatchObject({
    connections: [{ id: first.connection.id, canManageZone: true }], recommendation: "cloudflare",
  });
  expect(await service.detect(actor, org, { domain: "other.example" })).toMatchObject({ connections: [{ canManageZone: false }] });
  const started = await service.start(actor, org, { domain: input.domain, providerId: first.connection.id });
  expect(started.records.filter((record) => record.type === "MX")).toMatchObject([{ name: input.domain, value: "route5.mx.cloudflare.net" }]);
  expect(started.automation).toBeNull();
  mx.set(input.domain, ["route5.mx.cloudflare.net"]);
  expect((await service.detect(actor, org, { domain: input.domain })).hasExistingMail).toBe(false);
  mx.set(input.domain, ["route7.mx.cloudflare.net"]);
  expect((await service.detect(actor, org, { domain: input.domain })).hasExistingMail).toBe(true);
});

test("classifies Cloudflare permission, credential, and zone errors before saving", async () => {
  const org = await createOrg();
  const input = { driver: "cloudflare", apiToken: cloudflareToken, domain: "example.com", roles } as const;
  problem = "cfPermission";
  expect(await service.connectAccount(actor, org, input)).toEqual({ ok: false, problem: "missingPermissions", missingPermissions: ["emailSending"] });
  expect(await service.connectAccount(actor, org, { ...input, apiToken: "invalid-token-abc12345" })).toEqual({ ok: false, problem: "invalidCredentials" });
  expect(await service.connectAccount(actor, org, { ...input, domain: "other.example" })).toEqual({ ok: false, problem: "zoneNotFound" });
  expect(await providers.list(actor, org)).toEqual([]);
  expect(await service.connectAccount(actor, org, { ...input, domain: undefined, roles: { send: true, receive: false } })).toMatchObject({
    ok: true, connection: { name: "Cloudflare · Example Cloud" }, steps: [],
  });
});

test("connects Resend and reuses its signing endpoint, with distinct names for different keys", async () => {
  const org = await createOrg();
  const input = { driver: "resend", apiKey: resendKey, roles } as const;
  const first = await service.connectAccount(actor, org, input);
  expect(first).toMatchObject({ ok: true, reused: false, connection: { name: "Resend", capabilities: { receive: true, deliveryEvents: true } },
    steps: [{ id: "events", status: "done" }] });
  if (!first.ok) throw new Error("Expected a Resend connection");
  expect([...hooks.values()]).toEqual([{ id: "hook-1", endpoint: providerWebhookUrl(origin, first.connection.id), events: RESEND_WEBHOOK_EVENTS }]);
  const reused = await service.connectAccount(actor, org, input);
  expect(reused).toMatchObject({ ok: true, reused: true, connection: { id: first.connection.id } });
  expect(vendorCalls.filter((call) => call === "POST /webhooks")).toHaveLength(1);
  expect(vendorCalls).toContain("GET /webhooks/hook-1");
  expect(JSON.stringify(reused)).not.toContain(signingSecret);
  const [stored] = await database.db.select().from(providerConnections).where(eq(providerConnections.id, first.connection.id));
  expect(JSON.stringify(stored)).not.toContain(signingSecret);
  expect(await service.connectAccount(actor, org, { ...input, apiKey: "re_valid_87654321" })).toMatchObject({
    ok: true, reused: false, connection: { name: "Resend (2)" },
  });
  expect(await service.connectAccount(actor, org, { ...input, apiKey: "re_invalid" })).toEqual({ ok: false, problem: "invalidCredentials" });
});

test("rejects webhook onboarding before any mutation when the public origin is unsuitable", async () => {
  const org = await createOrg();
  publicOrigin = "http://mail.example.com";
  expect(await service.connectAccount(actor, org, { driver: "resend", apiKey: resendKey, roles: { send: true, receive: false } }))
    .toEqual({ ok: false, problem: "publicAddress", message: "notHttps" });
  publicOrigin = "https://localhost:3000";
  expect(await service.connectAccount(actor, org, { driver: "cloudflare", apiToken: cloudflareToken, roles }))
    .toEqual({ ok: false, problem: "publicAddress", message: "notPublic" });
  expect(await service.connectAccount(actor, org, awsInput)).toEqual({ ok: false, problem: "publicAddress", message: "notPublic" });
  expect(vendorCalls).toEqual([]);
  expect(awsCalls).toEqual([]);
  expect(await providers.list(actor, org)).toEqual([]);
});

test("keeps a Resend connection with a failed vendor step and retries with the same ID", async () => {
  const org = await createOrg();
  const input = { driver: "resend", apiKey: resendKey, roles } as const;
  problem = "resendWebhook";
  const failed = await service.connectAccount(actor, org, input);
  expect(failed).toMatchObject({ ok: true, reused: false, steps: [{ id: "events", status: "failed" }] });
  if (!failed.ok) throw new Error("Expected a retained Resend connection");
  expect(JSON.stringify(failed)).not.toContain(resendKey);
  problem = undefined;
  expect(await service.connectAccount(actor, org, input)).toMatchObject({
    ok: true, reused: true, connection: { id: failed.connection.id }, steps: [{ id: "events", status: "done" }],
  });
});

test("Resend surfaces access and throttling failures before saving credentials", async () => {
  const org = await createOrg();
  const input = { driver: "resend", apiKey: resendKey, roles } as const;
  resendFailure = { path: "GET /domains", response: Response.json({ name: "restricted_api_key",
    message: "This API key is restricted to only send emails." }, { status: 401 }) };
  expect(await service.connectAccount(actor, org, input)).toMatchObject({ ok: false, problem: "permission" });
  resendFailure = { path: "GET /domains", response: Response.json({ name: "rate_limit_exceeded" },
    { status: 429, headers: { "retry-after": "30" } }) };
  expect(await service.connectAccount(actor, org, input)).toMatchObject({ ok: false, problem: "rateLimited" });
  resendFailure = { path: "GET /domains", response: new Response("<html>Bad gateway</html>") };
  expect(await service.connectAccount(actor, org, input)).toMatchObject({ ok: false, problem: "vendor", message: "Provider returned an invalid response" });
  expect(await providers.list(actor, org)).toEqual([]);
});

test("a send-only Resend key connects without attempting webhook management", async () => {
  const org = await createOrg();
  resendFailure = { path: "GET /domains", response: Response.json({ statusCode: 401, name: "restricted_api_key",
    message: "This API key is restricted to only send emails." }, { status: 401 }) };
  const result = await service.connectAccount(actor, org, { driver: "resend", apiKey: resendKey, roles: { send: true, receive: false } });
  expect(result).toMatchObject({ ok: true, connection: { capabilities: { send: true, receive: false, deliveryEvents: false } }, steps: [] });
  expect(vendorCalls).toEqual(["GET /domains"]);
});

test("Resend step failures retain actionable details and redact both credentials", async () => {
  const org = await createOrg();
  const input = { driver: "resend", apiKey: resendKey, roles } as const;
  for (const [response, expected] of [
    [Response.json({ object: "webhook", id: "hook" }), { problem: "invalidResponse" }],
    [Response.json({ id: "hook", signing_secret: "malformed" }), { problem: "invalidResponse" }],
    [Response.json({ name: "invalid_permission" }, { status: 403 }), { problem: "permission" }],
    [Response.json({ name: "validation_error", message: "Invalid endpoint URL" }, { status: 422 }),
      { problem: "endpoint", message: "Invalid endpoint URL" }],
    [Response.json({ name: "invalid_parameter", message: `Invalid events ${resendKey} ${signingSecret}` }, { status: 422 }),
      { problem: "vendor", message: "Invalid events [redacted] [redacted]" }],
  ] as const) {
    resendFailure = { path: "POST /webhooks", response };
    const result = await service.connectAccount(actor, org, input);
    expect(result).toMatchObject({ ok: true, steps: [{ id: "events", status: "failed", ...expected }] });
    expect(JSON.stringify(result)).not.toContain(resendKey);
    expect(JSON.stringify(result)).not.toContain(signingSecret);
  }
});

test("connects SES and reuses exact credentials when repeating provisioning", async () => {
  const org = await createOrg();
  const first = await service.connectAccount(actor, org, awsInput);
  expect(first).toMatchObject({ ok: true, reused: false, connection: { name: "Amazon SES · us-east-1",
    capabilities: { send: true, receive: true, deliveryEvents: true } }, steps: [
    { id: "events", status: "done" }, { id: "subscription", status: "done" },
    { id: "storage", status: "done" }, { id: "subscription", status: "done" },
  ] });
  if (!first.ok) throw new Error("Expected an SES connection");
  expect(await service.connectAccount(actor, org, awsInput)).toMatchObject({ ok: true, reused: true, connection: { id: first.connection.id } });
  expect(awsCalls).toContain("GetAccountCommand");
  expect(awsCalls).toContain("SubscribeCommand");
});

test("distinguishes SES inspection errors from retryable provisioning errors", async () => {
  const org = await createOrg();
  problem = "awsCredentials";
  expect(await service.connectAccount(actor, org, awsInput)).toEqual({ ok: false, problem: "invalidCredentials" });
  problem = "awsPermission";
  expect(await service.connectAccount(actor, org, awsInput)).toEqual({ ok: false, problem: "missingPermissions", missingPermissions: ["ses:GetAccount"] });
  expect(await providers.list(actor, org)).toMatchObject([{ enabled: false }]);
  problem = "awsProvisioning";
  const failed = await service.connectAccount(actor, org, awsInput);
  expect(failed).toMatchObject({ ok: true, reused: true, steps: [{ id: "events", status: "failed" }, { id: "storage", status: "failed" }] });
  expect(JSON.stringify(failed)).not.toContain(awsInput.secretAccessKey);
  if (!failed.ok) throw new Error("Expected an SES connection");
  const repair = await providerSetup.awsConnect(actor, org, {
    connectionId: failed.connection.id, sending: true, receiving: false,
  }, createAwsClient);
  expect(repair.steps).toEqual([{
    id: "events", status: "failed", message: `Failed to call vendor using ${" ".repeat(260)}[redacted]`,
  }]);
});

test("Cloudflare send-only health ignores zone access and checks only token and sending", async () => {
  const org = await createOrg();
  const { id } = await providers.create(actor, org, { driver: "cloudflare", name: "Send only",
    fields: { apiToken: cloudflareToken, accountId: "account-1" } });
  const tested = await providers.testConnection(actor, org, {}, id);
  expect(vendorCalls).toEqual(["GET /user/tokens/verify", "GET /accounts/account-1/email/sending/limits"]);
  expect(tested).toEqual({ status: "passed", cloudflare: { status: "ready", accountId: "account-1", checks: [
    { key: "token", state: "pass" },
    { key: "zones", state: "skipped" },
    { key: "dns", state: "skipped" },
    { key: "zoneSettings", state: "skipped" },
    { key: "routingRules", state: "skipped" },
    { key: "workers", state: "skipped" },
    { key: "sending", state: "pass" },
  ] } });
  expect((await providers.get(actor, org, id)).health).toBe("healthy");
  problem = "cfSending";
  expect(await providers.testConnection(actor, org, {}, id)).toMatchObject({ status: "failed", failed: ["send"] });
  expect((await providers.get(actor, org, id)).health).toBe("unhealthy");
});

test("Cloudflare receiving only survives Worker setup and settings updates", async () => {
  const org = await createOrg();
  problem = "cfSending";
  const linked = await service.connectAccount(actor, org, { driver: "cloudflare", apiToken: cloudflareToken,
    domain: "example.com", roles: { receive: true, send: false } });
  expect(linked).toMatchObject({ ok: true, connection: { capabilities: { receive: true, send: false } } });
  if (!linked.ok) throw new Error("Expected connection");
  const id = linked.connection.id;
  const tested = await providers.testConnection(actor, org, {}, id);
  expect(tested.status).toBe("passed");
  expect(tested.cloudflare?.status).toBe("ready");
  expect(tested.cloudflare?.checks).toContainEqual({ key: "sending", state: "skipped" });
  expect(JSON.stringify(tested)).not.toContain(cloudflareToken);
  await providers.update(actor, org, id, { fields: { transport: "rest" } });
  expect((await providers.readConnectionSettings(org, id)).capabilities.send).toBe(false);
  await expect(providers.getRuntimeConnection(org, id, "send")).rejects.toThrow();
});
