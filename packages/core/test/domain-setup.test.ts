import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { createDbClient, domains, member, organization, runMigrations, user, type DbClient } from "@openagentinbox/db";
import type { AwsSetupClient, LiveDnsResolver } from "@openagentinbox/providers";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError, type ActorContext } from "@openagentinbox/shared";
import { eq } from "drizzle-orm";
import { AuthzService } from "../src/authz";
import { DomainService } from "../src/domain-service";
import { DomainSetupService, mergeSpfMechanisms } from "../src/domain-setup";
import { InboxService } from "../src/inbox-service";
import { ProviderService } from "../src/provider-service";

const owner: ActorContext = { credential: "session", userId: "d-owner", scopes: [] };
const otherOwner: ActorContext = { credential: "session", userId: "d-other", scopes: [] };
const viewer: ActorContext = { credential: "session", userId: "d-viewer", scopes: [] };
const env = { APP_ENCRYPTION_KEY: "cd".repeat(32) };
const resendKey = "re_secret_resend_key_123";
const cloudflareToken = "cf-domain-token-abcdefghijklmnop";

// ---- fake DNS -------------------------------------------------------------
const ns = new Map<string, string[]>();
const txt = new Map<string, string[][]>();
const mx = new Map<string, { exchange: string; priority: number }[]>();
const cname = new Map<string, string[]>();
const notFound = () => Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
const dns: LiveDnsResolver = {
  async resolveNs(name) { const found = ns.get(name); if (!found) throw notFound(); return found; },
  async resolveTxt(name) { return txt.get(name) ?? []; },
  async resolveMx(name) { return mx.get(name) ?? []; },
  async resolveCname(name) { return cname.get(name) ?? []; },
};

// ---- fake Resend and Cloudflare APIs ---------------------------------------
const resendDomains = new Map<string, Record<string, unknown>>();
const resendCreates: unknown[] = [];
const cloudflareRecords: { id: string; type: string; name: string; content: string; priority?: number; ttl: number }[] = [];
const cloudflareBatches: { deletes: { id: string }[]; patches: unknown[]; posts: { type: string; name: string; content: string }[] }[] = [];
let nextRecord = 1;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

async function fakeFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  const method = init?.method ?? "GET";
  const auth = new Headers(init?.headers).get("authorization");
  if (url.hostname === "api.resend.com") {
    if (auth !== `Bearer ${resendKey}`) return json({ message: "Invalid API key" }, 401);
    if (url.pathname === "/domains" && method === "GET") {
      return json({ data: [...resendDomains.values()].map(({ id, name }) => ({ id, name })) });
    }
    if (url.pathname === "/domains" && method === "POST") {
      const body = JSON.parse(String(init?.body));
      resendCreates.push(body);
      const created = {
        id: "rd-1", name: body.name, status: "not_started", capabilities: body.capabilities,
        records: [
          { record: "SPF", name: "send", type: "MX", value: "feedback-smtp.us-east-1.amazonses.com", priority: 10, status: "not_started" },
          { record: "SPF", name: "send", type: "TXT", value: "\"v=spf1 include:amazonses.com ~all\"", status: "not_started" },
          { record: "DKIM", name: "resend._domainkey", type: "TXT", value: "p=MIGfMA0GCSqGSIb3DQEB", status: "not_started" },
        ],
      };
      resendDomains.set(created.id, created);
      return json(created);
    }
    const match = /^\/domains\/([\w-]+)(\/verify)?$/.exec(url.pathname);
    if (match && resendDomains.has(match[1]!)) return json(match[2] ? { object: "domain", id: match[1] } : resendDomains.get(match[1]!));
    return json({ message: "Not found" }, 404);
  }
  if (url.hostname === "api.cloudflare.com") {
    if (auth !== `Bearer ${cloudflareToken}`) return json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, 403);
    const path = url.pathname.replace(/^\/client\/v4/, "");
    if (path === "/zones") {
      const name = url.searchParams.get("name");
      const zones = [{ id: "zone-acme", name: "acme.com", account: { id: "acct-1", name: "Acme" } }];
      return json({ success: true, result: name ? zones.filter((zone) => zone.name === name) : zones, result_info: { total_pages: 1 } });
    }
    if (path === "/zones/zone-acme/dns_records" && method === "GET") {
      const name = url.searchParams.get("name.exact");
      return json({ success: true, result: cloudflareRecords.filter((record) => record.name === name), result_info: { total_pages: 1 } });
    }
    if (path === "/zones/zone-acme/dns_records/batch" && method === "POST") {
      const batch = JSON.parse(String(init?.body));
      cloudflareBatches.push(batch);
      for (const { id } of batch.deletes) cloudflareRecords.splice(cloudflareRecords.findIndex((record) => record.id === id), 1);
      for (const patch of batch.patches) Object.assign(cloudflareRecords.find((record) => record.id === patch.id)!, patch);
      for (const post of batch.posts) cloudflareRecords.push({ ...post, id: `rec${nextRecord++}` });
      return json({ success: true, result: {} });
    }
    return json({ success: false, errors: [{ code: 7003, message: "No route" }] }, 404);
  }
  throw new Error(`Unexpected request to ${url}`);
}

// ---- fake SES ----------------------------------------------------------------
const sesIdentity = { created: false };
const fakeAws = {
  receivingSupported: true,
  async domainIdentity(domain: string, create: boolean) {
    if (create) sesIdentity.created = true;
    if (!sesIdentity.created) return null;
    return {
      domain, verified: false, status: "PENDING",
      records: [{ type: "CNAME" as const, name: `tok1._domainkey.${domain}`, value: "tok1.dkim.amazonses.com" }],
    };
  },
  close() {},
} as unknown as AwsSetupClient;

let connection: DbClient;
let providers: ProviderService;
let domainService: DomainService;
let setup: DomainSetupService;
let inboxes: InboxService;

beforeAll(async () => {
  connection = createDbClient({ pglite: new PGlite() });
  await runMigrations(connection.db);
  const { db } = connection;
  await db.insert(user).values([
    { id: "d-owner", name: "Owner", email: "d-owner@example.com" },
    { id: "d-other", name: "Other", email: "d-other@example.com" },
    { id: "d-viewer", name: "Viewer", email: "d-viewer@example.com" },
  ]);
  await db.insert(organization).values([
    { id: "dom-a", name: "Domains A", slug: "domains-a" },
    { id: "dom-b", name: "Domains B", slug: "domains-b" },
  ]);
  await db.insert(member).values([
    { id: "d-owner", organizationId: "dom-a", userId: "d-owner", role: "owner" },
    { id: "d-other", organizationId: "dom-b", userId: "d-other", role: "owner" },
    { id: "d-viewer", organizationId: "dom-a", userId: "d-viewer", role: "viewer" },
  ]);
  const authz = new AuthzService(db, {
    async verifySession() { return null; }, async verifyApiKey() { return null; }, async verifyOAuthToken() { return null; },
  });
  providers = new ProviderService(db, authz, { env });
  domainService = new DomainService(db, authz, { dns });
  setup = new DomainSetupService(db, authz, providers, domainService, {
    confirmationSecret: "domain-setup-test-secret", env, dns, fetch: fakeFetch, createAwsClient: () => fakeAws,
  });
  inboxes = new InboxService(db, authz);

  ns.set("acme.com", ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"]);
  mx.set("acme.com", [{ exchange: "aspmx.l.google.com", priority: 1 }]);
  txt.set("acme.com", [["v=spf1 include:_spf.google.com ~all"]]);
  txt.set("send.acme.com", [["v=spf1 include:mailer.example.net ~all"]]);
});

afterAll(async () => {
  await connection?.close();
});

describe("mergeSpfMechanisms", () => {
  test("adds missing mechanisms before the final all and keeps existing senders", () => {
    expect(mergeSpfMechanisms("v=spf1 include:_spf.google.com ~all", "v=spf1 include:amazonses.com ~all"))
      .toBe("v=spf1 include:_spf.google.com include:amazonses.com ~all");
    expect(mergeSpfMechanisms("\"v=spf1 include:amazonses.com -all\"", "v=spf1 include:amazonses.com ~all"))
      .toBe("v=spf1 include:amazonses.com -all");
    expect(mergeSpfMechanisms("v=spf1 a mx", "v=spf1 include:amazonses.com ~all")).toBe("v=spf1 a mx include:amazonses.com");
    expect(mergeSpfMechanisms("v=spf1 redirect=_spf.example.com", "v=spf1 include:x.example ~all"))
      .toBe("v=spf1 include:x.example redirect=_spf.example.com");
  });
});

describe("DomainSetupService", () => {
  let domainId: string;
  let resendId: string;
  let sesId: string;

  test("links a Resend sending service, prepares the domain at Resend and lists every record it needs", async () => {
    domainId = (await domainService.create(owner, "dom-a", { name: "acme.com" })).id;
    resendId = (await providers.create(owner, "dom-a", {
      driver: "resend", name: "Resend", fields: { apiKey: resendKey },
    })).id;

    const view = await setup.link(owner, "dom-a", domainId, { sending: resendId });
    expect(resendCreates).toEqual([{ name: "acme.com", capabilities: { sending: "enabled", receiving: "disabled" } }]);
    expect(view.services.sending).toMatchObject({ id: resendId, driver: "resend", status: "pending" });
    expect(view.services.receiving).toBeNull();
    expect(view.dnsHost).toMatchObject({ id: "cloudflare", url: "https://dash.cloudflare.com/" });
    expect(view.mailHost).toMatchObject({ id: "google" });
    expect(view.automation).toMatchObject({ provider: "cloudflare", state: "needsToken" });
    expect(view.ready).toBe(false);

    const byPurpose = (purpose: string) => view.records.filter((record) => record.purpose === purpose);
    expect(byPurpose("ownership")).toHaveLength(1);
    expect(byPurpose("ownership")[0]).toMatchObject({ state: "missing", host: "_openagentinbox" });
    expect(byPurpose("signing")[0]).toMatchObject({ type: "TXT", name: "resend._domainkey.acme.com", host: "resend._domainkey", state: "missing" });
    // The existing SPF record at send.acme.com is merged rather than replaced.
    expect(view.records.find((record) => record.type === "TXT" && record.name === "send.acme.com")).toMatchObject({
      purpose: "senderPolicy", state: "update",
      value: "v=spf1 include:mailer.example.net include:amazonses.com ~all",
      current: ["v=spf1 include:mailer.example.net ~all"],
    });
    expect(view.records.find((record) => record.type === "MX")).toMatchObject({ name: "send.acme.com", priority: 10, state: "missing" });
    expect(byPurpose("dmarc")[0]).toMatchObject({ optional: true, value: "v=DMARC1; p=none" });
    expect(JSON.stringify(view)).not.toContain(resendKey);

    const [summary] = await setup.summaries(owner, "dom-a");
    expect(summary).toMatchObject({ id: domainId, sending: { id: resendId, driver: "resend" }, receiving: null, dnsConnected: false });
    // Required records only: ownership, MX, SPF and DKIM. DMARC is recommended.
    expect(summary!.records).toEqual({ total: 4, verified: 0 });
  });

  test("keeps other workspaces and read-only members out", async () => {
    await expect(setup.view(otherOwner, "dom-b", domainId)).rejects.toBeInstanceOf(NotFoundError);
    await expect(setup.view(otherOwner, "dom-a", domainId)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(setup.view(viewer, "dom-a", domainId)).rejects.toBeInstanceOf(ForbiddenError);
    const foreign = await providers.create(otherOwner, "dom-b", {
      driver: "resend", name: "Foreign", fields: { apiKey: resendKey },
    });
    await expect(setup.link(owner, "dom-a", domainId, { sending: foreign.id })).rejects.toBeInstanceOf(ValidationError);
    // A sending connection can't be chosen for receiving.
    await expect(setup.link(owner, "dom-a", domainId, { receiving: resendId })).rejects.toBeInstanceOf(ValidationError);
  });

  test("reports action for a verified Resend domain with sending disabled", async () => {
    const domain = await domainService.create(owner, "dom-a", { name: "receive-only.example" });
    resendDomains.set("rd-no-send", {
      id: "rd-no-send", name: domain.name, status: "verified",
      capabilities: { sending: "disabled", receiving: "enabled" }, records: [],
    });
    const view = await setup.link(owner, "dom-a", domain.id, { sending: resendId });
    expect(view.services.sending).toMatchObject({ status: "action", reason: "resendSendingOff" });
  });

  test("warns before moving mail away from the current mail host when SES receives", async () => {
    sesId = (await providers.create(owner, "dom-a", {
      driver: "ses", name: "SES receiving",
      fields: {
        region: "us-east-1", accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        inboundTopicArn: "arn:aws:sns:us-east-1:123456789012:inbound",
      },
    })).id;
    const view = await setup.link(owner, "dom-a", domainId, { receiving: sesId });
    expect(sesIdentity.created).toBe(true);
    expect(view.services.receiving).toMatchObject({ driver: "ses", status: "pending" });
    expect(view.records.find((record) => record.purpose === "receiving")).toMatchObject({
      type: "MX", name: "acme.com", value: "inbound-smtp.us-east-1.amazonaws.com", priority: 10, state: "replace",
      current: ["1 aspmx.l.google.com"],
    });
    expect(view.records.find((record) => record.type === "CNAME")).toMatchObject({ purpose: "signing", provider: "ses", state: "missing" });
    expect(view.replacesMailHost).toBe(true);
  });

  test("connects a Cloudflare token and only changes MX after the reviewed confirmation", async () => {
    expect(await setup.connectCloudflare(owner, "dom-a", domainId, { apiToken: "cf-wrong-token-abcdefghijklmnop" }))
      .toEqual({ ok: false, problem: "invalidToken" });
    const connected = await setup.connectCloudflare(owner, "dom-a", domainId, { apiToken: cloudflareToken });
    expect(connected.ok).toBe(true);
    if (!connected.ok) throw new Error("not connected");
    expect(connected.view.automation?.state).toBe("ready");
    expect(connected.view.domain.dnsConnected).toBe(true);
    expect(JSON.stringify(connected.view)).not.toContain(cloudflareToken);
    const [row] = await connection.db.select().from(domains).where(eq(domains.id, domainId));
    expect(row?.dnsCredentials?.encrypted).toStartWith("v1:");
    expect(JSON.stringify(row)).not.toContain(cloudflareToken);

    cloudflareRecords.push({ id: "google-mx", type: "MX", name: "acme.com", content: "aspmx.l.google.com", priority: 1, ttl: 1 });
    const review = await setup.autoConfigure(owner, "dom-a", domainId, {});
    expect(review.status).toBe("needsConfirmation");
    if (review.status !== "needsConfirmation") throw new Error("expected a review");
    expect(review.changes).toContainEqual(expect.objectContaining({ action: "update", before: expect.objectContaining({ id: "google-mx" }) }));
    expect(cloudflareBatches).toHaveLength(0);

    // A forged token is refused and nothing is written.
    const forged = await setup.autoConfigure(owner, "dom-a", domainId, { confirmationToken: "forged", expiresAt: review.expiresAt });
    expect(forged.status).toBe("changed");
    expect(cloudflareBatches).toHaveLength(0);

    const applied = await setup.autoConfigure(owner, "dom-a", domainId, { confirmationToken: review.confirmationToken, expiresAt: review.expiresAt });
    expect(applied.status).toBe("applied");
    expect(cloudflareBatches).toHaveLength(1);
    const names = cloudflareRecords.map((record) => `${record.type} ${record.name} ${record.content}`);
    expect(names).toContain("MX acme.com inbound-smtp.us-east-1.amazonaws.com");
    expect(names).not.toContain("MX acme.com aspmx.l.google.com");
    expect(names).toContain("CNAME tok1._domainkey.acme.com tok1.dkim.amazonses.com");
    expect(names).toContain("TXT send.acme.com v=spf1 include:mailer.example.net include:amazonses.com ~all");
    expect(names.some((name) => name.startsWith("TXT _openagentinbox.acme.com "))).toBe(true);

    expect((await setup.disconnectDns(owner, "dom-a", domainId)).domain.dnsConnected).toBe(false);
  });

  test("verifies domain ownership once live DNS matches and creates an inbox on the linked domain", async () => {
    for (const record of cloudflareRecords) {
      if (record.type === "MX") mx.set(record.name, [...(record.name === "acme.com" ? [] : mx.get(record.name) ?? []), { exchange: record.content, priority: record.priority ?? 10 }]);
      else if (record.type === "CNAME") cname.set(record.name, [record.content]);
      else txt.set(record.name, [...(txt.get(record.name) ?? []).filter(([value]) => !/^v=spf1/.test(value ?? "") || !/^v=spf1/.test(record.content)), [record.content]]);
    }
    sesIdentity.created = true;
    resendDomains.get("rd-1")!.status = "verified";
    const view = await setup.check(owner, "dom-a", domainId);
    expect(view.records.filter((record) => !record.optional && record.state !== "ok")).toEqual([]);
    // SES still reports the identity as pending, so the domain waits for it.
    expect(view.services.receiving?.status).toBe("pending");
    expect(view.ready).toBe(false);

    const inbox = await inboxes.create(owner, "dom-a", { domainId, localPart: "hello" });
    expect(inbox).toMatchObject({ domainId, email: "hello@acme.com" });
    expect(view.domain).toMatchObject({ receiveProviderId: sesId, sendProviderId: resendId, status: "verified" });
    await expect(domainService.remove(owner, "dom-a", domainId)).rejects.toThrow("Domain still has inboxes");
    const aliasDomain = await domainService.create(owner, "dom-a", { name: "alias.acme.com" });
    txt.set("_openagentinbox.alias.acme.com", [[aliasDomain.dnsRecords[0]!.value]]);
    await domainService.verify(owner, "dom-a", aliasDomain.id);
    await inboxes.addAlias(owner, inbox.id, { domainId: aliasDomain.id, localPart: "contact" });
    await expect(domainService.remove(owner, "dom-a", aliasDomain.id)).rejects.toThrow("Domain still has inboxes");
    expect(await setup.registerFromProvider(otherOwner, "dom-b", { domain: "acme.com" })).toBeNull();
  });

  test("allows a shared pending name, then reserves it for the first workspace to verify", async () => {
    const name = "pending.example.org";
    const first = await domainService.create(owner, "dom-a", { name });
    const second = await domainService.create(otherOwner, "dom-b", { name: "PENDING.Example.ORG" });
    expect(second.id).not.toBe(first.id);
    await expect(domainService.create(owner, "dom-a", { name })).rejects.toBeInstanceOf(ConflictError);
    txt.set(`_openagentinbox.${name}`, [[first.dnsRecords[0]!.value], [second.dnsRecords[0]!.value]]);
    const results = await Promise.allSettled([
      domainService.verify(owner, "dom-a", first.id),
      domainService.verify(otherOwner, "dom-b", second.id),
    ]);
    const verified = results.find((result) => result.status === "fulfilled");
    const rejected = results.find((result) => result.status === "rejected");
    expect(verified?.value.status).toBe("verified");
    expect(rejected?.reason).toBeInstanceOf(ConflictError);
    if (verified?.value.id === second.id) {
      // Replace the losing claim, then confirm the verified name is unavailable for a new registration.
      await domainService.remove(owner, "dom-a", first.id);
      await expect(domainService.create(owner, "dom-a", { name })).rejects.toBeInstanceOf(ConflictError);
    } else {
      await domainService.remove(otherOwner, "dom-b", second.id);
      await expect(domainService.create(otherOwner, "dom-b", { name })).rejects.toBeInstanceOf(ConflictError);
    }
  });

  test("discovers a Cloudflare zone through any workspace provider and ignores archived providers", async () => {
    const provider = await providers.create(owner, "dom-a", {
      driver: "cloudflare", name: "DNS access", fields: { accountId: "acct-1", apiToken: cloudflareToken },
    });
    const subdomain = await domainService.create(owner, "dom-a", { name: "new.acme.com" });
    ns.set(subdomain.name, ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"]);
    expect((await setup.view(owner, "dom-a", subdomain.id)).automation?.state).toBe("ready");
    await providers.remove(owner, "dom-a", provider.id);
    expect((await setup.view(owner, "dom-a", subdomain.id)).automation?.state).toBe("needsToken");
    await expect(setup.link(owner, "dom-a", subdomain.id, { sending: provider.id })).rejects.toBeInstanceOf(ValidationError);
  });
});
