import { expect, test } from "bun:test";
import {
  AwsSetupClient, CloudflareSetupClient, cloudflareTokenTemplateUrl, cloudflareWorkerName, getProviderCapabilities, mergeSpf, sesInboundMxRecord,
  type AwsSetupClients, type ProviderFetch,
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
        return { id, name: `zone-${id}.example.com`, account: { id: "account" } };
      }), { result_info: { total_pages: 11 } });
    },
  });
  const zones = await new CloudflareSetupClient(token, fetcher).listZones();
  expect(calls).toHaveLength(11);
  expect(zones).toHaveLength(501);
  expect(zones.at(-1)?.id).toBe("501");
});

test("token template link pre-fills only documented Cloudflare permission keys", () => {
  const url = new URL(cloudflareTokenTemplateUrl());
  expect(url.origin + url.pathname).toBe("https://dash.cloudflare.com/profile/api-tokens");
  expect(JSON.parse(url.searchParams.get("permissionGroupKeys")!)).toEqual([
    { key: "workers_scripts", type: "edit" }, { key: "zone", type: "read" },
    { key: "zone_settings", type: "edit" }, { key: "dns", type: "edit" },
  ]);
  expect(url.searchParams.get("accountId")).toBe("*");
  expect(url.searchParams.get("zoneId")).toBe("all");
});

test("SPF merge keeps existing senders and adds Cloudflare before the all mechanism", () => {
  expect(mergeSpf("v=spf1 include:amazonses.com ~all")).toBe("v=spf1 include:amazonses.com include:_spf.mx.cloudflare.net ~all");
  expect(mergeSpf("\"v=spf1 include:_spf.mx.cloudflare.net ~all\"")).toBe("v=spf1 include:_spf.mx.cloudflare.net ~all");
  expect(mergeSpf("v=spf1 mx")).toBe("v=spf1 mx include:_spf.mx.cloudflare.net");
});

test("Cloudflare plan flags MX that would be replaced, SPF changes, a foreign catch-all, and missing permissions", async () => {
  const { fetcher } = cloudflareFake({
    "GET /zones/zone1/email/routing": () => ok({ enabled: false, status: "unconfigured" }),
    "GET /zones/zone1/email/routing/dns": () => ok([
      { type: "MX", name: "example.com", content: "route1.mx.cloudflare.net", priority: 12 },
      { type: "TXT", name: "example.com", content: "v=spf1 include:_spf.mx.cloudflare.net ~all" },
    ]),
    "GET /zones/zone1/dns_records?name.exact=example.com&per_page=100": () => ok([
      { id: "mx1", type: "MX", name: "example.com", content: "mx.oldhost.net", priority: 10 },
      { id: "spf1", type: "TXT", name: "example.com", content: "\"v=spf1 include:amazonses.com ~all\"" },
      { id: "a1", type: "A", name: "example.com", content: "192.0.2.1" },
    ]),
    "GET /zones/zone1/email/routing/rules/catch_all": () => ok({
      enabled: true, actions: [{ type: "forward", value: ["owner@elsewhere.net"] }], matchers: [{ type: "all" }],
    }),
    "GET /accounts/acct1/workers/scripts": () => ({ status: 403, body: { success: false, errors: [{ code: 10000, message: "Authentication error" }] } }),
  });
  const plan = await new CloudflareSetupClient(token, fetcher).plan(zone);
  expect(plan.missingPermissions).toEqual(["workersScripts"]);
  expect(plan.routingEnabled).toBe(false);
  expect(plan.conflictingMx.map((record) => record.content)).toEqual(["mx.oldhost.net"]);
  expect(plan.spfUpdate?.after).toBe("v=spf1 include:amazonses.com include:_spf.mx.cloudflare.net ~all");
  expect(plan.catchAllConflict).toBe(true);
  expect(plan.requiresDnsConfirmation).toBe(true);
});

test("Cloudflare setup uploads the Worker with a secret binding, enables routing, and points the catch-all at it", async () => {
  const workerName = cloudflareWorkerName("4f6c2a10-1111-2222-3333-444455556666");
  expect(workerName).toBe("openagentinbox-inbound-4f6c2a101111");
  let uploaded: FormData | undefined;
  const { fetcher, calls } = cloudflareFake({
    [`PUT /accounts/acct1/workers/scripts/${workerName}`]: (call) => {
      uploaded = call.body as FormData;
      return ok({ id: workerName });
    },
    "DELETE /zones/zone1/dns_records/mx1": () => ok({ id: "mx1" }),
    "PATCH /zones/zone1/dns_records/spf1": () => ok({ id: "spf1" }),
    "POST /zones/zone1/email/routing/dns": () => ok({ enabled: true, status: "ready" }),
    "GET /zones/zone1/email/routing": () => ok({ enabled: true, status: "ready" }),
    "PUT /zones/zone1/email/routing/rules/catch_all": () => ok({ enabled: true }),
  });
  const client = new CloudflareSetupClient(token, fetcher);
  await client.uploadWorker("acct1", workerName, "export default {}", "s".repeat(64));
  const metadata = JSON.parse(await (uploaded!.get("metadata") as Blob).text());
  expect(metadata).toMatchObject({ main_module: "worker.js", bindings: [{ type: "secret_text", name: "OAI_WEBHOOK_SECRET", text: "s".repeat(64) }] });
  const module = uploaded!.get("worker.js") as Blob;
  expect(module.type).toBe("application/javascript+module");

  const status = await client.enableRouting({
    zone, missingPermissions: [], routingEnabled: false, routingStatus: null, requiredRecords: [],
    conflictingMx: [{ id: "mx1", type: "MX", name: "example.com", content: "mx.oldhost.net" }],
    spfUpdate: { before: { id: "spf1", type: "TXT", name: "example.com", content: "v=spf1 ~all" }, after: "v=spf1 include:_spf.mx.cloudflare.net ~all" },
    catchAll: null, catchAllConflict: false, requiresDnsConfirmation: true,
  });
  expect(status).toEqual({ status: "ready", enabled: true });
  await client.routeCatchAll("zone1", workerName);
  expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
    `PUT /accounts/acct1/workers/scripts/${workerName}`,
    "DELETE /zones/zone1/dns_records/mx1",
    "PATCH /zones/zone1/dns_records/spf1",
    "POST /zones/zone1/email/routing/dns",
    "GET /zones/zone1/email/routing",
    "PUT /zones/zone1/email/routing/rules/catch_all",
  ]);
  expect(calls.at(-1)!.body).toEqual({
    name: "OpenAgentInbox", enabled: true, matchers: [{ type: "all" }], actions: [{ type: "worker", value: [workerName] }],
  });
});

test("Cloudflare API errors keep the vendor message so the user knows what to fix", async () => {
  const { fetcher } = cloudflareFake({
    "GET /zones?status=active&per_page=50&page=1": () => ({ status: 400, body: { success: false, errors: [{ code: 6003, message: "Invalid request headers" }] } }),
  });
  await expect(new CloudflareSetupClient(token, fetcher).listZones()).rejects.toThrow("Invalid request headers");
  expect(() => new CloudflareSetupClient("short")).toThrow();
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

test("SES receiving setup creates private storage and adds a rule to the existing active rule set", async () => {
  const topicArn = "arn:aws:sns:us-west-2:123456789012:openagentinbox-inbound-abcdef123456";
  const { clients, calls } = awsFake({
    CreateTopicCommand: () => ({ TopicArn: topicArn }),
    CreateBucketCommand: () => ({}),
    PutPublicAccessBlockCommand: () => ({}),
    PutBucketLifecycleConfigurationCommand: () => ({}),
    SubscribeCommand: () => ({ SubscriptionArn: "pending confirmation" }),
    DescribeActiveReceiptRuleSetCommand: () => ({ Metadata: { Name: "existing-set" } }),
    PutBucketPolicyCommand: () => ({}),
    CreateReceiptRuleCommand: () => ({}),
  });
  const client = new AwsSetupClient(credentials, clients);
  const target = await client.prepareReceiving("abcdef123456");
  expect(target).toEqual({ topicArn, bucket: "openagentinbox-inbound-123456789012-abcdef123456", objectPrefix: "inbound/" });
  await client.subscribe(topicArn, "https://mail.example.com/webhooks/providers/conn1");
  const result = await client.activateReceiving("abcdef123456", "Example.com", target);
  expect(result.ruleSetName).toBe("existing-set");
  expect(result.mx).toEqual(sesInboundMxRecord("us-west-2", "example.com"));
  expect(result.mx.value).toBe("inbound-smtp.us-west-2.amazonaws.com");
  const names = calls.map((call) => call.name);
  // An existing active rule set is extended, never replaced or re-activated.
  expect(names).not.toContain("CreateReceiptRuleSetCommand");
  expect(names).not.toContain("SetActiveReceiptRuleSetCommand");
  const policy = JSON.parse(String(calls.find((call) => call.name === "PutBucketPolicyCommand")!.input.Policy));
  expect(policy.Statement[0].Condition.StringEquals["AWS:SourceArn"])
    .toBe("arn:aws:ses:us-west-2:123456789012:receipt-rule-set/existing-set:receipt-rule/openagentinbox-abcdef123456");
  expect(calls.find((call) => call.name === "CreateBucketCommand")!.input.CreateBucketConfiguration).toEqual({ LocationConstraint: "us-west-2" });
  const rule = calls.find((call) => call.name === "CreateReceiptRuleCommand")!.input.Rule as Record<string, unknown>;
  expect(rule).toMatchObject({ Enabled: true, ScanEnabled: true, Recipients: ["example.com"] });
});

test("SES receiving setup creates and activates a rule set only when none is active", async () => {
  const { clients, calls } = awsFake({
    DescribeActiveReceiptRuleSetCommand: () => ({}),
    PutBucketPolicyCommand: () => ({}),
    CreateReceiptRuleSetCommand: () => ({}),
    CreateReceiptRuleCommand: () => ({}),
    SetActiveReceiptRuleSetCommand: () => ({}),
  });
  await new AwsSetupClient(credentials, clients).activateReceiving("abcdef123456", "example.com", {
    topicArn: "arn:aws:sns:us-west-2:123456789012:t", bucket: "b", objectPrefix: "inbound/",
  });
  expect(calls.map((call) => call.name)).toEqual([
    "DescribeActiveReceiptRuleSetCommand", "PutBucketPolicyCommand", "CreateReceiptRuleSetCommand",
    "CreateReceiptRuleCommand", "SetActiveReceiptRuleSetCommand",
  ]);
});

test("SES sending setup publishes delivery events through a topic SES is allowed to use", async () => {
  const topicArn = "arn:aws:sns:us-west-2:123456789012:openagentinbox-events-abcdef123456";
  const { clients, calls } = awsFake({
    CreateTopicCommand: () => ({ TopicArn: topicArn }),
    SetTopicAttributesCommand: () => ({}),
    CreateConfigurationSetCommand: () => { throw Object.assign(new Error("exists"), { name: "AlreadyExistsException" }); },
    CreateConfigurationSetEventDestinationCommand: () => ({}),
  });
  const result = await new AwsSetupClient(credentials, clients).prepareSending("abcdef123456");
  expect(result).toEqual({ configurationSet: "openagentinbox-abcdef123456", topicArn });
  const policy = JSON.parse(String(calls.find((call) => call.name === "SetTopicAttributesCommand")!.input.AttributeValue));
  expect(policy.Statement[0].Condition.StringEquals["AWS:SourceArn"])
    .toBe("arn:aws:ses:us-west-2:123456789012:configuration-set/openagentinbox-abcdef123456");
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
  });
});
