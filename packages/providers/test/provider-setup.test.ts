import { expect, test } from "bun:test";
import {
  AwsSetupClient, CloudflareSetupClient, cloudflareDnsTokenTemplateUrl, cloudflareTokenTemplateUrl, cloudflareWorkerName, getProviderCapabilities, matchingCloudflareZone,
  RESEND_WEBHOOK_EVENTS, ResendDomainsClient, ResendWebhooksClient, sesMailFromRecords, sesSetupPolicy, type AwsSetupClients, type ProviderFetch,
} from "../src";

const token = "cf-test-token-0123456789abcdef";
const zone = { id: "zone1", name: "example.com", accountId: "acct1", accountName: "Acme" };

type Call = { method: string; path: string; body?: unknown };

function cloudflareFake(routes: Record<string, (call: Call) => { status?: number; body: unknown }>) {
  const calls: Call[] = [];
  const fetcher: ProviderFetch = async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://api.cloudflare.com");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${token}`);
    const path = url.pathname.replace("/client/v4", "") + url.search;
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
    const call = { method, path, body };
    calls.push(call);
    const handler = routes[`${method} ${path}`] ?? routes[`${method} ${url.pathname.replace("/client/v4", "")}`];
    if (!handler) return Response.json({ success: false, errors: [{ code: 7003, message: `No route ${method} ${path}` }] }, { status: 404 });
    const result = handler(call);
    return Response.json(result.body, { status: result.status ?? 200 });
  };
  return { fetcher, calls };
}

const ok = (result: unknown, extra: Record<string, unknown> = {}) => ({ body: { success: true, errors: [], result, ...extra } });

test("provider discovery keeps Resend inbound MIME support and lists Cloudflare zones beyond page ten", async () => {
  const fields = { apiKey: "re_fixture", webhookSecret: "fixture-secret" };
  expect(getProviderCapabilities("resend", fields)).toMatchObject({
    send: true, receive: true, rawMessage: "when_available", supportsRawMime: true,
  });
  expect(getProviderCapabilities("resend", { apiKey: fields.apiKey }).supportsRawMime).toBe(false);
  const { fetcher, calls } = cloudflareFake({
    "GET /zones": ({ path }) => {
      const page = Number(new URL(path, "https://example.com").searchParams.get("page"));
      const count = page === 11 ? 1 : 50;
      return ok(Array.from({ length: count }, (_, index) => {
        const id = String((page - 1) * 50 + index + 1).padStart(3, "0");
        return { id, status: "active", name: `zone-${id}.example.com`, account: { id: "account" } };
      }), { result_info: { total_pages: 11 } });
    },
  });
  const zones = await new CloudflareSetupClient(token, fetcher).listZones();
  expect(calls).toHaveLength(11);
  expect(zones).toHaveLength(501);
  expect(zones.at(-1)?.id).toBe("501");
});

test("token template link pre-fills all Cloudflare permission keys", () => {
  const dnsUrl = new URL(cloudflareDnsTokenTemplateUrl());
  expect(JSON.parse(dnsUrl.searchParams.get("permissionGroupKeys")!)).toEqual([
    { key: "zone", type: "read" }, { key: "dns", type: "edit" },
  ]);
  const url = new URL(cloudflareTokenTemplateUrl());
  expect(url.origin + url.pathname).toBe("https://dash.cloudflare.com/profile/api-tokens");
  expect(JSON.parse(url.searchParams.get("permissionGroupKeys")!)).toEqual([
    { key: "workers_scripts", type: "edit" }, { key: "zone", type: "read" },
    { key: "zone_settings", type: "edit" }, { key: "dns", type: "read" },
    { key: "email_sending", type: "edit" }, { key: "email_routing_rule", type: "edit" },
  ]);
  expect(url.searchParams.get("accountId")).toBe("*");
  expect(url.searchParams.get("zoneId")).toBe("all");
});

test("Cloudflare plan flags MX that would be replaced, SPF changes, a foreign catch-all, and missing permissions", async () => {
  const { fetcher } = cloudflareFake({
    "GET /zones/zone1/email/routing": () => ok({ enabled: false, status: "unconfigured" }),
    "GET /zones/zone1/email/routing/dns": () => ok([
      { type: "MX", name: "example.com", content: "route1.mx.cloudflare.net", priority: 12 },
      { type: "TXT", name: "example.com", content: "v=spf1 include:_spf.mx.cloudflare.net ~all" },
    ]),
    "GET /zones/zone1/dns_records": () => ok([
      { id: "mx1", type: "MX", name: "example.com", content: "mx.oldhost.net", priority: 10 },
      { id: "spf1", type: "TXT", name: "example.com", content: "\"v=spf1 include:amazonses.com ~all\"" },
      { id: "a1", type: "A", name: "example.com", content: "192.0.2.1" },
    ]),
    "GET /zones/zone1/email/routing/rules/catch_all": () => ok({
      enabled: true, actions: [{ type: "forward", value: ["owner@elsewhere.net"] }], matchers: [{ type: "all" }],
    }),
    "GET /zones/zone1/email/routing/rules": () => ({ status: 403, body: { success: false, errors: [{ code: 10000, message: "Authentication error" }] } }),
  });
  const plan = await new CloudflareSetupClient(token, fetcher).plan(zone, "worker");
  expect(plan.missingPermissions).toEqual(["emailRoutingRules"]);
  expect(plan.routingEnabled).toBe(false);
  expect(plan.requiredRecords.map((record) => record.type)).toEqual(["MX", "TXT"]);
  expect(plan.catchAllConflict).toBe(true);
  expect(await new CloudflareSetupClient(token, fetcher).routeCatchAll(zone.id, "worker")).toBe(false);
  expect(plan.dnsConflict).toBe(true);
  await expect(new CloudflareSetupClient(token, fetcher).enableRouting(plan)).rejects.toThrow("Review");
});

test("enabling routing preserves an external catch-all and still checks DNS and permissions", async () => {
  const { fetcher, calls } = cloudflareFake({
    "GET /zones/zone1/email/routing": () => ok({ enabled: false }),
    "GET /zones/zone1/email/routing/dns": () => ok([
      { type: "MX", name: "@", content: "route1.mx.cloudflare.net", priority: 10 },
      { type: "TXT", name: "@", content: "v=spf1 include:_spf.mx.cloudflare.net ~all" },
    ]),
    "GET /zones/zone1/dns_records": () => ok([]),
    "GET /zones/zone1/email/routing/rules": () => ok([]),
    "GET /zones/zone1/email/routing/rules/catch_all": () => ok({
      enabled: true, actions: [{ type: "forward", value: ["owner@elsewhere.net"] }],
    }),
    "POST /zones/zone1/email/routing/dns": () => ok({ enabled: true }),
  });
  const client = new CloudflareSetupClient(token, fetcher);
  const plan = await client.plan(zone, "worker");
  expect(plan.catchAllConflict).toBe(true);
  await expect(client.enableRouting({ ...plan, dnsConflict: true })).rejects.toThrow("Review");
  await expect(client.enableRouting({ ...plan, missingPermissions: ["emailRoutingRules"] })).rejects.toThrow("Review");
  await client.enableRouting(plan);
  expect(calls.filter(call => call.method !== "GET")).toEqual([
    { method: "POST", path: "/zones/zone1/email/routing/dns", body: { name: zone.name } },
  ]);
});

test("Cloudflare subdomain plans use the closest zone and ignore routing rules for neighboring domains", async () => {
  const domain = "agents.example.com";
  const zones = [zone, { ...zone, id: "child", name: domain }, { ...zone, id: "foreign", name: domain, accountId: "other" }];
  expect(matchingCloudflareZone(zones, `nested.${domain}`, zone.accountId)?.id).toBe("child");
  expect(matchingCloudflareZone(zones, "agents.notexample.com")).toBeUndefined();
  expect(matchingCloudflareZone(zones, domain, "other")?.id).toBe("foreign");
  const { fetcher, calls } = cloudflareFake({
    "GET /zones/zone1/email/routing": () => ok({ enabled: true }),
    "GET /zones/zone1/email/routing/dns": () => ok([
      { type: "MX", name: "example.com.", content: "route1.mx.cloudflare.net", priority: 10 },
      { type: "TXT", name: "selector._domainkey.example.com", content: "p=public" },
    ]),
    "GET /zones/zone1/dns_records": () => ok([]),
    "GET /zones/zone1/email/routing/rules": () => ok([{
      enabled: true, matchers: [{ type: "literal", field: "to", value: "elsewhere@example.com" }],
      actions: [{ type: "worker", value: ["worker"] }],
    }]),
  });
  const plan = await new CloudflareSetupClient(token, fetcher).plan(zone, "worker", { domain });
  expect(plan).toMatchObject({ routingEnabled: false, routesAddresses: false, catchAll: null, catchAllConflict: false });
  expect(plan.requiredRecords.map((record) => record.name)).toEqual([domain, `selector._domainkey.${domain}`]);
  expect(calls.find((call) => call.path.includes("/routing/dns"))?.path).toBe("/zones/zone1/email/routing/dns");
  expect(calls.find((call) => call.path.includes("/dns_records"))?.path).toContain(`name.exact=${domain}`);
  expect(calls.some((call) => call.path.includes("catch_all"))).toBe(false);
});

test("Cloudflare routes with a changed MX priority or duplicate SPF records require DNS review", async () => {
  const mx = { type: "MX", name: zone.name, content: "route1.mx.cloudflare.net", priority: 10 };
  const spf = { type: "TXT", name: zone.name, content: "v=spf1 include:_spf.mx.cloudflare.net ~all" };
  for (const existing of [[{ ...mx, priority: 5 }], [mx, spf, spf], [mx, spf]]) {
    const { fetcher } = cloudflareFake({
      "GET /zones/zone1/email/routing": () => ok({ enabled: false }),
      "GET /zones/zone1/email/routing/dns": () => ok([mx, spf]),
      "GET /zones/zone1/dns_records": () => ok(existing),
      "GET /zones/zone1/email/routing/rules/catch_all": () => ok({ enabled: false }),
    });
    expect((await new CloudflareSetupClient(token, fetcher).plan(zone)).dnsConflict).toBe(true);
  }
});

test("Cloudflare setup uploads the Worker with a secret binding, enables routing, and points the catch-all at it", async () => {
  const workerName = cloudflareWorkerName("4f6c2a10-1111-2222-3333-444455556666");
  expect(workerName).toBe("openagentinbox-receive-email-i7h4kdtra");
  expect(cloudflareWorkerName("4f6c2a10-1111-2222-3333-444455556667")).not.toBe(workerName);
  let uploaded: FormData | undefined;
  const { fetcher, calls } = cloudflareFake({
    [`PUT /accounts/acct1/workers/scripts/${workerName}`]: (call) => {
      uploaded = call.body as FormData;
      return ok({ id: workerName });
    },
    "POST /zones/zone1/email/routing/dns": () => ok({ enabled: true, status: "ready" }),
    "GET /zones/zone1/email/routing/rules/catch_all": () => ok({ enabled: true, actions: [{ type: "drop" }] }),
    "PUT /zones/zone1/email/routing/rules/catch_all": () => ok({ enabled: true }),
  });
  const client = new CloudflareSetupClient(token, fetcher);
  await client.uploadWorker("acct1", workerName, "export default {}", "s".repeat(64));
  const metadata = JSON.parse(await (uploaded!.get("metadata") as Blob).text());
  expect(metadata).toMatchObject({
    main_module: "worker.js", observability: { enabled: true, head_sampling_rate: 1 },
    bindings: [{ type: "secret_text", name: "OAI_WEBHOOK_SECRET", text: "s".repeat(64) }],
  });
  const module = uploaded!.get("worker.js") as Blob;
  expect(module.type).toBe("application/javascript+module");

  await client.enableRouting({
    zone, domain: zone.name, missingPermissions: [], routingEnabled: false, routingDnsReady: false, requiredRecords: [],
    supportSubaddress: false, addressRulesUsed: 0, addressRuleEmails: [],
    catchAll: null, routesAddresses: false, catchAllConflict: false, dnsConflict: false,
  });
  expect(await client.routeCatchAll("zone1", workerName)).toBe(true);
  expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
    `PUT /accounts/acct1/workers/scripts/${workerName}`,
    "POST /zones/zone1/email/routing/dns",
    "GET /zones/zone1/email/routing/rules/catch_all",
    "PUT /zones/zone1/email/routing/rules/catch_all",
  ]);
  expect(calls.at(-1)!.body).toEqual({
    name: "OpenAgentInbox catch-all", enabled: true, matchers: [{ type: "all" }], actions: [{ type: "worker", value: [workerName] }],
  });
});

test("address routing respects foreign rules and finds this Worker beyond the first page", async () => {
  const workerName = "my-worker";
  const literal = (value: string) => [{ type: "literal", field: "to", value }];
  const { calls, fetcher } = cloudflareFake({
    "GET /zones/zone1/email/routing": () => ok({ enabled: true }),
    "GET /zones/zone1/email/routing/dns": () => ok([]),
    "GET /zones/zone1/dns_records": () => ok([]),
    "GET /zones/zone1/email/routing/rules/catch_all": () => ok({ enabled: true, actions: [{ type: "drop" }] }),
    "GET /zones/zone1/email/routing/rules": ({ path }) => ok(path.endsWith("page=1")
      ? [{ id: "external", enabled: true, matchers: literal("owner@example.com"), actions: [{ type: "forward" }] }]
      : [{ id: "ours", enabled: true, matchers: literal("mail@example.com"), actions: [{ type: "worker", value: [workerName] }] }],
    { result_info: { total_pages: 2 } }),
    "POST /zones/zone1/email/routing/rules": () => ok({}),
  });
  const client = new CloudflareSetupClient(token, fetcher);
  expect((await client.plan(zone, workerName)).routesAddresses).toBe(true);
  await client.routeAddresses(zone.id, workerName, ["mail@example.com", "new@example.com"]);
  await expect(client.routeAddresses(zone.id, workerName, ["owner@example.com"])).rejects.toThrow("already handles");
  const writes = calls.filter((call) => call.method !== "GET");
  expect(writes.map((call) => call.method)).toEqual(["POST"]);
  expect(writes[0]!.body).toMatchObject({ matchers: literal("new@example.com") });
});

test("manual rules targeting our Worker are never adopted, enabled or removed", async () => {
  const address = "manual@example.com";
  const rule = { id: "manual", name: "Customer rule", enabled: false,
    matchers: [{ type: "literal", field: "to", value: address }], actions: [{ type: "worker", value: ["ours"] }] };
  const { calls, fetcher } = cloudflareFake({ "GET /zones/zone1/email/routing/rules": () => ok([rule]) });
  const client = new CloudflareSetupClient(token, fetcher);
  await expect(client.routeAddresses(zone.id, "ours", [address], zone.name)).rejects.toThrow("already handles");
  await client.routeAddresses(zone.id, "ours", [], zone.name);
  rule.enabled = true;
  expect(await client.routeAddresses(zone.id, "ours", [address], zone.name)).toBe(1);
  await client.routeAddresses(zone.id, "ours", [], zone.name);
  expect(calls.filter(call => call.method !== "GET")).toEqual([]);
});

test("at the 200-rule limit a replacement fails without freeing the old address", async () => {
  const rules = Array.from({ length: 200 }, (_, n) => ({
    id: "rule-" + n, name: "OpenAgentInbox old" + n + "@example.com", enabled: true,
    matchers: [{ type: "literal", field: "to", value: "old" + n + "@example.com" }],
    actions: [{ type: "worker", value: ["ours"] }],
  }));
  const { calls, fetcher } = cloudflareFake({
    "GET /zones/zone1/email/routing/rules": () => ok(rules, { result_info: { total_pages: 1 } }),
  });
  const client = new CloudflareSetupClient(token, fetcher);
  await expect(client.routeAddresses(zone.id, "ours", ["new@example.com"], zone.name)).rejects.toMatchObject({
    responseCode: "cloudflareRuleLimit",
  });
  expect(calls.filter(call => call.method !== "GET")).toEqual([]);
});

test("literal reconciliation adds the replacement before deleting only our stale single-address rule", async () => {
  const literal = (value: string) => ({ type: "literal", field: "to", value });
  const worker = { type: "worker", value: ["ours"] };
  const old = { id: "old", name: "OpenAgentInbox old@example.com", enabled: true, matchers: [literal("old@example.com")], actions: [worker] };
  const { calls, fetcher } = cloudflareFake({
    "GET /zones/zone1/email/routing/rules": () => ok([
      old,
      { ...old, id: "manual", name: "Customer rule" },
      { ...old, id: "other", actions: [{ type: "worker", value: ["another"] }] },
      { ...old, id: "shared", actions: [worker, { type: "forward" }] },
      { ...old, id: "multi", matchers: [...old.matchers, literal("second@example.com")] },
      { ...old, id: "sub", name: "OpenAgentInbox old@sub.example.com", matchers: [literal("old@sub.example.com")] },
      { ...old, id: "catch_all", matchers: [{ type: "all" }] },
    ]),
    "POST /zones/zone1/email/routing/rules": () => ok({}),
    "DELETE /zones/zone1/email/routing/rules/old": () => ok(old),
  });
  await new CloudflareSetupClient(token, fetcher).routeAddresses(zone.id, "ours", ["new@example.com"], zone.name);
  expect(calls.filter(call => call.method !== "GET").map(call => `${call.method} ${call.path}`)).toEqual([
    "POST /zones/zone1/email/routing/rules",
    "DELETE /zones/zone1/email/routing/rules/old",
  ]);
});

test("Cloudflare API errors keep the vendor message so the user knows what to fix", async () => {
  const { fetcher } = cloudflareFake({
    "GET /zones?status=active&per_page=50&page=1": () => ({ status: 400, body: { success: false, errors: [{ code: 6003, message: "Invalid request headers" }] } }),
  });
  await expect(new CloudflareSetupClient(token, fetcher).listZones()).rejects.toThrow("Invalid request headers");
  expect(() => new CloudflareSetupClient("short")).toThrow();
});

test("Cloudflare lists accessible accounts across pages and onboards the apex sending domain", async () => {
  const collection = "/zones/zone1/email/sending/subdomains";
  let onboarded = false;
  const { fetcher, calls } = cloudflareFake({
    "GET /accounts": ({ path }) => {
      const page = new URL(path, "https://example.com").searchParams.get("page");
      return ok([{ id: `account${page}`, name: `Account ${page}` }], { result_info: { total_pages: 2 } });
    },
    [`GET ${collection}`]: () => ok(onboarded ? [{ name: "example.com", tag: "send1", enabled: true }] : []),
    [`POST ${collection}`]: ({ body }) => {
      expect(body).toEqual({ name: "example.com" });
      onboarded = true;
      return ok({ name: "example.com", tag: "send1", enabled: true });
    },
    [`PATCH ${collection}/send1`]: ({ body }) => {
      expect(body).toEqual({ drop_suppressed_recipients: true });
      return ok({ tag: "send1", drop_suppressed_recipients: true });
    },
    [`GET ${collection}/send1/dns`]: () => ok([
      { type: "MX", name: "cf-bounce.example.com", content: "route1.mx.cloudflare.net", priority: 20 },
      { type: "TXT", name: "cf-bounce._domainkey", content: "v=DKIM1; p=example" },
    ]),
  });
  const client = new CloudflareSetupClient(token, fetcher);
  expect(await client.listAccounts()).toEqual([{ id: "account1", name: "Account 1" }, { id: "account2", name: "Account 2" }]);
  expect(await client.sendingDomain(zone.id, zone.name)).toBeNull();
  await client.onboardSending(zone.id, "EXAMPLE.COM.");
  expect(await client.sendingDomain(zone.id, zone.name)).toEqual({ id: "send1", enabled: true, records: [
    { type: "MX", name: "cf-bounce.example.com", content: "route1.mx.cloudflare.net", priority: 20 },
    { type: "TXT", name: "cf-bounce._domainkey.example.com", content: "v=DKIM1; p=example" },
  ] });
  expect(calls.filter(({ method }) => method === "POST").map(({ path }) => path)).toEqual([collection]);
  expect(calls.filter(({ method }) => method === "PATCH").map(({ path }) => path)).toEqual([collection + "/send1"]);
});

test("Cloudflare plan reports sending permission errors only when sending is requested", async () => {
  const { fetcher, calls } = cloudflareFake({
    "GET /zones/zone1/email/routing": () => ok({ enabled: false }),
    "GET /zones/zone1/email/routing/dns": () => ok([]),
    "GET /zones/zone1/dns_records": () => ok([]),
    "GET /zones/zone1/email/routing/rules/catch_all": () => ok({ enabled: false }),
    "GET /zones/zone1/email/sending/subdomains": () => ({ status: 403, body: { success: false, errors: [{ code: 10000 }] } }),
  });
  const client = new CloudflareSetupClient(token, fetcher);
  expect((await client.plan(zone, undefined, { sending: false })).missingPermissions).toEqual([]);
  expect(calls.some(({ path }) => path.includes("email/sending"))).toBe(false);
  expect((await client.plan(zone, undefined, { sending: true })).missingPermissions).toEqual(["emailSending"]);
});

function awsFake(handlers: Record<string, (input: Record<string, unknown>) => unknown>) {
  const calls: { name: string; input: Record<string, unknown> }[] = [];
  const sender = { async send(command: unknown) {
    const name = (command as { constructor: { name: string } }).constructor.name;
    const input = (command as { input: Record<string, unknown> }).input;
    calls.push({ name, input });
    const handler = handlers[name];
    if (!handler) throw Object.assign(new Error(`Unexpected ${name}`), { name: "Unexpected" });
    return handler(input);
  } };
  const clients: AwsSetupClients = { sesv2: sender, ses: sender, sns: sender, s3: sender };
  return { clients, calls };
}

const credentials = { region: "us-west-2", accessKeyId: "AKIAEXAMPLEKEY123456", secretAccessKey: "secret/example/key/abcdefghij" };

test("SES account setup prepares policies and activates a receipt rule set only when none exists", async () => {
  for (const activeName of [undefined, "existing-set", "reconnected"]) {
    const legacy = activeName === "existing-set";
    const prefix = legacy ? "openagentinbox-inbound" : "openagentinbox-received-email";
    const topicArn = `arn:aws:sns:us-west-2:123456789012:${prefix}-abcdef123456`;
    const { clients, calls } = awsFake({
      CreateTopicCommand: () => ({ TopicArn: topicArn }),
      CreateBucketCommand: () => ({}), PutPublicAccessBlockCommand: () => ({}), PutBucketLifecycleConfigurationCommand: () => ({}),
      DescribeActiveReceiptRuleSetCommand: () => ({ Metadata: { Name: activeName } }),
      CreateReceiptRuleSetCommand: () => ({}), SetActiveReceiptRuleSetCommand: () => ({}),
      PutBucketPolicyCommand: () => ({}), SetTopicAttributesCommand: () => ({}), SubscribeCommand: () => ({}),
    });
    const client = new AwsSetupClient(credentials, clients);
    const inboundBucket = `${prefix}-123456789012-abcdef123456`;
    const target = activeName ? await client.prepareReceiving("new-provider-id", { inboundTopicArn: topicArn, inboundBucket, inboundObjectPrefix: "inbound/" })
      : await client.prepareReceiving("abcdef123456");
    expect(calls.find((call) => call.name === "CreateTopicCommand")!.input.Name).toBe(`${prefix}-abcdef123456`);
    expect(target).toEqual({ topicArn, bucket: `${prefix}-123456789012-abcdef123456`, objectPrefix: "inbound/" });
    await client.subscribe(topicArn, "https://mail.example.com/webhooks/providers/conn1");
    const names = calls.map((call) => call.name);
    expect(names.includes("CreateReceiptRuleSetCommand")).toBe(!activeName);
    expect(names.includes("SetActiveReceiptRuleSetCommand")).toBe(!activeName);
    expect(names).not.toContain("CreateReceiptRuleCommand");
    const s3 = JSON.parse(String(calls.find((call) => call.name === "PutBucketPolicyCommand")!.input.Policy));
    const sns = JSON.parse(String(calls.find((call) => call.name === "SetTopicAttributesCommand")!.input.AttributeValue));
    expect(s3.Statement[0].Condition).toEqual(sns.Statement[0].Condition);
    const ruleSet = activeName ?? "openagentinbox-receive-email";
    const rulePrefix = legacy ? "openagentinbox" : "openagentinbox-receive-email";
    const ruleArn = `arn:aws:ses:us-west-2:123456789012:receipt-rule-set/${ruleSet}:receipt-rule/${rulePrefix}-abcdef123456`;
    expect(s3.Statement[0].Condition.ArnLike["AWS:SourceArn"]).toEqual([ruleArn, `${ruleArn}-*`]);
    const receiving = awsFake({
      DescribeActiveReceiptRuleSetCommand: () => ({ Metadata: { Name: ruleSet } }),
      CreateReceiptRuleCommand: () => ({}),
    });
    await new AwsSetupClient(credentials, receiving.clients).activateReceiving("new-provider-id", "example.com", target);
    const rule = receiving.calls.find(call => call.name === "CreateReceiptRuleCommand")!.input.Rule as { Name: string };
    expect(rule.Name).toStartWith(`${rulePrefix}-abcdef123456-`);
  }
});

test("SES account repair reuses operator-supplied topics, storage and configuration sets", async () => {
  const { clients, calls } = awsFake({
    DescribeActiveReceiptRuleSetCommand: () => ({ Metadata: { Name: "operator-set" } }),
    CreateConfigurationSetCommand: () => ({}), CreateConfigurationSetEventDestinationCommand: () => ({}),
  });
  const client = new AwsSetupClient(credentials, clients);
  const topicArn = "arn:aws:sns:us-west-2:123456789012:manual";
  expect(await client.prepareReceiving("123456", { inboundTopicArn: topicArn })).toEqual({
    topicArn, bucket: undefined, objectPrefix: undefined,
  });
  expect(await client.prepareReceiving("123456", {
    inboundTopicArn: topicArn, inboundBucket: "customer-mail", inboundObjectPrefix: "mail/",
  })).toEqual({ topicArn, bucket: "customer-mail", objectPrefix: "mail/" });
  expect(await client.prepareSending("123456", { eventsTopicArn: topicArn, configurationSet: "custom" })).toEqual({
    topicArn, configurationSet: "custom",
  });
  expect(await client.prepareSending("123456", { eventsTopicArn: topicArn })).toEqual({
    topicArn, configurationSet: "openagentinbox-send-email-123456",
  });
  expect(calls.map(({ name }) => name)).toEqual([
    "DescribeActiveReceiptRuleSetCommand", "DescribeActiveReceiptRuleSetCommand",
    "CreateConfigurationSetCommand", "CreateConfigurationSetEventDestinationCommand",
  ]);
});

test("SES domain setup creates independent rules and repeated checks reuse a matching recipient", async () => {
  const rules: Record<string, unknown>[] = [];
  const { clients, calls } = awsFake({
    DescribeActiveReceiptRuleSetCommand: () => ({ Metadata: { Name: "existing-set" }, Rules: rules }),
    CreateReceiptRuleCommand: ({ Rule }) => rules.push(Rule as Record<string, unknown>),
  });
  const client = new AwsSetupClient(credentials, clients);
  const target = { topicArn: "arn:aws:sns:us-west-2:123456789012:openagentinbox-inbound-eeeeeeeeeeee", bucket: "inbound-bucket", objectPrefix: "inbound/" };
  await client.activateReceiving("abcdef123456", "Example.com", target);
  await client.activateReceiving("abcdef123456", "example.net", target);
  await client.activateReceiving("abcdef123456", "example.com", target);
  expect(rules.map((rule) => rule.Recipients)).toEqual([["example.com"], ["example.net"]]);
  expect(new Set(rules.map((rule) => rule.Name)).size).toBe(2);
  expect(String(rules[0]!.Name)).toStartWith("openagentinbox-eeeeeeeeeeee-");
  expect(rules[0]).toMatchObject({ Enabled: true, ScanEnabled: true, Actions: [{ S3Action: {
    BucketName: target.bucket, ObjectKeyPrefix: target.objectPrefix, TopicArn: target.topicArn,
  } }] });
  await client.activateReceiving("abcdef123456", "sns.example.com", { topicArn: target.topicArn });
  expect(rules[2]).toMatchObject({ Actions: [{ SNSAction: { TopicArn: target.topicArn, Encoding: "Base64" } }] });
  expect(calls.every((call) => ["DescribeActiveReceiptRuleSetCommand", "CreateReceiptRuleCommand"].includes(call.name))).toBe(true);
});

test("SES sending setup publishes delivery events through a topic SES is allowed to use", async () => {
  const topicArn = "arn:aws:sns:us-west-2:123456789012:openagentinbox-delivery-events-abcdef123456";
  const { clients, calls } = awsFake({
    CreateTopicCommand: () => ({ TopicArn: topicArn }),
    SetTopicAttributesCommand: () => ({}),
    CreateConfigurationSetCommand: () => { throw Object.assign(new Error("exists"), { name: "AlreadyExistsException" }); },
    CreateConfigurationSetEventDestinationCommand: () => ({}),
  });
  const result = await new AwsSetupClient(credentials, clients).prepareSending("abcdef123456");
  expect(calls.find(call => call.name === "CreateTopicCommand")!.input.Name).toBe("openagentinbox-delivery-events-abcdef123456");
  expect(result).toEqual({ configurationSet: "openagentinbox-send-email-abcdef123456", topicArn });
  const policy = JSON.parse(String(calls.find((call) => call.name === "SetTopicAttributesCommand")!.input.AttributeValue));
  expect(policy.Statement[0].Condition.StringEquals["AWS:SourceArn"])
    .toBe("arn:aws:ses:us-west-2:123456789012:configuration-set/openagentinbox-send-email-abcdef123456");
  const destination = calls.find((call) => call.name === "CreateConfigurationSetEventDestinationCommand")!.input.EventDestination as Record<string, unknown>;
  expect(destination.MatchingEventTypes).toContain("DELIVERY");
  expect(destination.MatchingEventTypes).toContain("BOUNCE");
});

test("SES domain identity returns DKIM CNAME records from the signing zone", async () => {
  const { clients } = awsFake({
    GetEmailIdentityCommand: () => { throw Object.assign(new Error("missing"), { name: "NotFoundException" }); },
    CreateEmailIdentityCommand: () => ({ VerifiedForSendingStatus: false, DkimAttributes: { Tokens: ["tok1"], SigningHostedZone: "dkim.amazonses.com" } }),
  });
  const identity = await new AwsSetupClient(credentials, clients).domainIdentity("example.com", true);
  expect(identity).toEqual({
    domain: "example.com", verified: false, status: "PENDING",
    records: [{ type: "CNAME", name: "tok1._domainkey.example.com", value: "tok1.dkim.amazonses.com" }],
    mailFrom: { domain: null, status: null },
  });
});

test("SES MAIL FROM records and configuration use the custom bounce hostname", async () => {
  let mailFromDomain: unknown;
  const { clients, calls } = awsFake({
    GetEmailIdentityCommand: () => ({ MailFromAttributes: { MailFromDomain: mailFromDomain, MailFromDomainStatus: "SUCCESS" } }),
    PutEmailIdentityMailFromAttributesCommand: (input) => { mailFromDomain = input.MailFromDomain; },
  });
  const client = new AwsSetupClient(credentials, clients);
  expect(sesMailFromRecords(credentials.region, "BOUNCE.EXAMPLE.COM.")).toEqual([
    { type: "MX", name: "bounce.example.com", value: "feedback-smtp.us-west-2.amazonses.com", priority: 10 },
    { type: "TXT", name: "bounce.example.com", value: "v=spf1 include:amazonses.com ~all" },
  ]);
  await client.ensureMailFrom("example.com", "bounce.example.com");
  await client.ensureMailFrom("EXAMPLE.COM.", "BOUNCE.EXAMPLE.COM.");
  expect(calls.filter(({ name }) => name === "PutEmailIdentityMailFromAttributesCommand")).toEqual([{
    name: "PutEmailIdentityMailFromAttributesCommand",
    input: { EmailIdentity: "example.com", MailFromDomain: "bounce.example.com", BehaviorOnMxFailure: "USE_DEFAULT_VALUE" },
  }]);
  expect((await client.domainIdentity("example.com", false)).mailFrom).toEqual({ domain: "bounce.example.com", status: "SUCCESS" });
  expect(sesSetupPolicy.Statement[0]!.Action).toContain("ses:PutEmailIdentityMailFromAttributes");
});

test("Resend webhooks create, reuse across pages, and update changed event sets in place", async () => {
  const endpoint = "https://mail.example.com/webhooks/providers/example";
  const signingSecret = "whsec_fixture";
  let registered: { id: string; endpoint: string; events: string[] } | undefined;
  const calls: string[] = [];
  const fetcher: ProviderFetch = async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://api.resend.com");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer re_fixture");
    const call = `${init?.method ?? "GET"} ${url.pathname}${url.search}`;
    calls.push(call);
    switch (call) {
      case "GET /webhooks":
        return Response.json({ data: [{ id: "other", endpoint: "https://other.example.com/hook" }], has_more: true });
      case "GET /webhooks?limit=100&after=other":
        return Response.json({ data: registered ? [registered] : [] });
      case "POST /webhooks":
        registered = { id: "hook", ...JSON.parse(String(init?.body)) };
        return Response.json({ id: registered!.id, signing_secret: signingSecret });
      case "GET /webhooks/hook":
        return Response.json({ ...registered, signing_secret: signingSecret });
      case "PATCH /webhooks/hook":
        expect(JSON.parse(String(init?.body))).toEqual({ events: RESEND_WEBHOOK_EVENTS });
        registered!.events = RESEND_WEBHOOK_EVENTS;
        return Response.json({ id: "hook" });
      default:
        throw new Error(`Unexpected Resend call ${call}`);
    }
  };
  const client = new ResendWebhooksClient("re_fixture", fetcher);
  const initial = ["email.sent", "email.delivered"];
  expect(await client.ensure(endpoint, initial)).toEqual({ id: "hook", signingSecret, created: true });
  expect(registered).toEqual({ id: "hook", endpoint, events: initial });
  expect(await client.ensure(endpoint, [...initial].reverse())).toEqual({ id: "hook", signingSecret, created: false });
  expect(calls.filter((call) => call.startsWith("PATCH"))).toHaveLength(0);
  expect(await client.ensure(endpoint, RESEND_WEBHOOK_EVENTS)).toEqual({ id: "hook", signingSecret, created: false });
  expect(calls.filter((call) => !call.startsWith("GET"))).toEqual(["POST /webhooks", "PATCH /webhooks/hook"]);
});

test("Resend capabilities PATCH preserves omitted roles and reads the resulting domain records", async () => {
  const calls: string[] = [];
  const fetcher: ProviderFetch = async (input, init) => {
    expect(String(input)).toBe("https://api.resend.com/domains/resend-domain");
    calls.push(init?.method ?? "GET");
    if (init?.method === "PATCH") {
      expect(JSON.parse(String(init.body))).toEqual({ capabilities: { receiving: "enabled" } });
      return Response.json({ object: "domain", id: "resend-domain" });
    }
    return Response.json({ id: "resend-domain", name: "example.com", status: "pending",
      capabilities: { sending: "disabled", receiving: "enabled" },
      records: [{ type: "MX", name: "@", value: "inbound.example.net", priority: 10 }],
    });
  };
  const domains = new ResendDomainsClient("re_fixture", fetcher);
  expect(await domains.updateCapabilities("resend-domain", { receiving: true })).toMatchObject({
    name: "example.com", sending: false, receiving: true,
    records: [{ type: "MX", name: "example.com", value: "inbound.example.net", priority: 10 }],
  });
  expect(calls).toEqual(["PATCH", "GET"]);
});

const checkRoutes = {
  "GET /user/tokens/verify": () => ok({ status: "active" }),
  "GET /zones": () => ok([{ ...zone, status: "active", account: { id: zone.accountId } }]),
  "GET /zones/zone1/dns_records?per_page=1": () => ok([]),
  "GET /zones/zone1/email/routing": () => ok({}),
  "GET /zones/zone1/email/routing/rules/catch_all": () => ok({}),
  "GET /accounts/acct1/workers/scripts": () => ok([]),
  "GET /accounts/acct1/email/sending/limits": () => ok({}),
};
const denied = (code: number, status = 403) => ({ status, body: { success: false, errors: [{ code }] } });
test("Cloudflare token checks pass with read-only requests in order", async () => {
  const { calls, fetcher } = cloudflareFake(checkRoutes);
  const result = await new CloudflareSetupClient(token, fetcher).checkToken(undefined, "mail.example.com");
  expect(result.status).toBe("ready");
  expect(result.accountId).toBe("acct1");
  expect(calls.map(c => c.method + " " + c.path.replace("?status=active&per_page=50&page=1", ""))).toEqual(Object.keys(checkRoutes));
  expect(JSON.stringify(result)).not.toContain(token);
});
for (const [key, path, response, state] of [
  ["sending", "/accounts/acct1/email/sending/limits", denied(10105), "unavailable"],
  ["sending", "/accounts/acct1/email/sending/limits", denied(10102, 400), "missing"],
  ["dns", "/zones/zone1/dns_records?per_page=1", denied(10000), "missing"],
  ["token", "/user/tokens/verify", ok({ status: "disabled" }), "missing"],
  ["zones", "/zones", ok([]), "missing"],
] as const) test(`Cloudflare token check: ${key} ${state}`, async () => {
  const { fetcher, calls } = cloudflareFake({ ...checkRoutes, ["GET " + path]: () => response });
  const result = await new CloudflareSetupClient(token, fetcher).checkToken();
  expect(result.status).toBe(key === "token" ? "invalid" : "incomplete");
  expect(result.checks).toContainEqual({ key, state });
  expect(result.checks.filter(c => c.state !== "skipped")).toHaveLength(calls.length);
});
test("Cloudflare token check propagates 5xx even with a permission code", async () => {
  const { fetcher } = cloudflareFake({ ...checkRoutes, "GET /zones": () => denied(10000, 503) });
  await expect(new CloudflareSetupClient(token, fetcher).checkToken()).rejects.toMatchObject({ status: 503 });
});
test("Cloudflare account token retries verification on token type error", async () => {
  const { fetcher } = cloudflareFake({ ...checkRoutes, "GET /user/tokens/verify": () => denied(10103, 401),
    "GET /accounts/acct1/tokens/verify": () => ok({ status: "active" }) });
  expect((await new CloudflareSetupClient(token, fetcher).checkToken("acct1")).status).toBe("ready");
});
