import { afterAll, beforeAll, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import {
  AuthzService, CLOUDFLARE_WORKER_JOB, ConfigService, DomainService, DomainSetupService, enqueueCloudflareWorkers,
  ProviderService, ProviderSetupService, providerWebhookUrl,
} from "@openagentinbox/core";
import {
  backgroundJobs, claimBackgroundJob, createDbClient, domains, member, organization, providerConnections, runMigrations, user,
} from "@openagentinbox/db";
import { cloudflareWorkerName, generateCloudflareEmailWorker, managedWorkerVersions, WORKER_VERSION, type ProviderFetch } from "@openagentinbox/providers";
import { eq, sql } from "drizzle-orm";
import { handleClaim } from "./runner";

const { db, close } = createDbClient({ pglite: new PGlite() });
const owner = { credential: "session" as const, userId: "manager", scopes: [] };
const authz = new AuthzService(db, {
  verifySession: async () => null, verifyApiKey: async () => null, verifyOAuthToken: async () => null,
});
const org = "org";
const credentials = { apiToken: "test-cloudflare-token-fixture", accountId: "acct" };
const secret = "signed-test-worker-secret".repeat(2);
const encryptionKey = "ab".repeat(32);
const origin = "https://original.example.org";

beforeAll(async () => {
  await runMigrations(db);
  await db.insert(user).values({ id: owner.userId, name: "Manager", email: "manager@example.org", role: "admin" });
  await db.insert(organization).values({ id: org, name: org, slug: org });
  await db.insert(member).values({ id: "member", userId: owner.userId, organizationId: org, role: "owner" });
}, 30000);
afterAll(close);

// Snapshot of the deployed generator at 4cc97d4.
function legacy(endpoint: string) {
  return `const endpoint = ${JSON.stringify(endpoint)};
const encoder = new TextEncoder();
const hex = (value) => Array.from(new Uint8Array(value), (byte) => byte.toString(16).padStart(2, '0')).join('');

export default {
  async email(message, env) {
    const raw = await new Response(message.raw).arrayBuffer();
    const timestamp = String(Math.floor(Date.now() / 1000));
    const digest = hex(await crypto.subtle.digest('SHA-256', raw));
    const key = await crypto.subtle.importKey('raw', encoder.encode(env.OAI_WEBHOOK_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const signed = [timestamp, message.from, message.to, new URL(endpoint).pathname, digest].join('\\n');
    const signature = hex(await crypto.subtle.sign('HMAC', key, encoder.encode(signed)));
    const response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'message/rfc822',
        'x-oai-timestamp': timestamp,
        'x-oai-from': message.from,
        'x-oai-to': message.to,
        'x-oai-signature': signature,
      },
      body: raw,
    });
    if (!response.ok) throw new Error('OpenAgentInbox did not accept the message');
  },
};
`;
}

async function fixture(fallback = origin) {
  const settings = new ConfigService(db, authz);
  const uploads: { url: string; binding: unknown; source: string }[] = [];
  const reads: string[] = [];
  const remote = { source: "", reject: false, loseResponse: false };
  const cloudflareFetch: ProviderFetch = async (url, init) => {
    const path = new URL(url).pathname;
    if (init?.method === "PUT") {
      const form = init.body as FormData;
      const source = await (form.get("worker.js") as File).text();
      uploads.push({ url: path, binding: JSON.parse(await (form.get("metadata") as File).text()).bindings, source });
      if (remote.reject) return Response.json({ success: false }, { status: 503 });
      remote.source = source;
      if (remote.loseResponse) throw new Error("Response lost after PUT");
    } else if (path.endsWith("/content/v2")) {
      reads.push(path);
      const form = new FormData();
      form.set("worker.js", new Blob([remote.source], { type: "application/javascript+module" }), "worker.js");
      return new Response(form);
    }
    return Response.json({ success: true, result: path.endsWith("/verify") ? { status: "active" } : [] });
  };
  const instance = { origin: fallback };
  const publicOrigin = () => settings.publicOrigin(instance.origin);
  const providers = new ProviderService(db, authz, { encryptionKey, cloudflareFetch, publicOrigin });
  const setup = new ProviderSetupService(authz, providers, { cloudflareFetch, publicOrigin: async () => origin });
  const { id } = await providers.create(owner, org, {
    driver: "cloudflare", name: crypto.randomUUID(), fields: { ...credentials, webhookSecret: secret },
  }, true);
  const workerName = cloudflareWorkerName(id);
  await providers.update(owner, org, id, { fields: { workerName } });
  const endpoint = providerWebhookUrl(origin, id);
  remote.source = legacy(endpoint);
  const config = async () => (await db.select().from(providerConnections).where(eq(providerConnections.id, id)))[0]!.encryptedConfig;
  const enqueue = () => enqueueCloudflareWorkers(db, { organizationId: org, id });
  const run = async () => {
    const job = await claimBackgroundJob(db, { workerId: "test", jobTypes: [CLOUDFLARE_WORKER_JOB], leaseMs: 60_000 });
    if (!job?.lockToken) throw new Error("Missing job");
    expect(job.payload).toMatchObject({ providerId: id, version: WORKER_VERSION });
    await handleClaim(db, { ...job, lockToken: job.lockToken }, (job, signal) =>
      providers.reconcileCloudflareWorker(job, signal, tx => settings.publicOrigin(instance.origin, tx)), new AbortController().signal);
    return (await db.select().from(backgroundJobs).where(eq(backgroundJobs.id, job.id)))[0]!;
  };
  return { id, instance, uploads, reads, remote, providers, setup, endpoint, workerName, config, enqueue, run, cloudflareFetch };
}

test("startup deduplicates legacy upgrades, preserves bindings and skips unchanged deployments", async () => {
  expect(managedWorkerVersions.at(-1)).toBe(WORKER_VERSION);
  const staging = "https://staging.example.org";
  const { id, providers, workerName, endpoint, reads, uploads, run, config } = await fixture(staging);
  await providers.create(owner, org, { driver: "cloudflare", name: "send only", fields: credentials });
  expect((await config()).workerVersion).toBeUndefined();
  await Promise.all([enqueueCloudflareWorkers(db), enqueueCloudflareWorkers(db)]);
  expect(await db.select().from(backgroundJobs)).toHaveLength(1);
  expect((await run()).status).toBe("completed");
  const path = "/client/v4/accounts/acct/workers/scripts/" + workerName;
  expect(reads).toEqual([path + "/content/v2", path + "/content/v2"]);
  expect(uploads).toEqual([{ url: path, binding: [{ type: "secret_text", name: "OAI_WEBHOOK_SECRET", text: secret }],
    source: generateCloudflareEmailWorker({ endpoint }) }]);
  expect(uploads[0]!.source).toContain("sha256:" + WORKER_VERSION);
  expect(await config()).toMatchObject({ workerVersion: WORKER_VERSION, workerEndpoint: endpoint });
  await providers.update(owner, org, id, { fields: { transport: "rest" } });
  await enqueueCloudflareWorkers(db);
  expect((await db.select().from(backgroundJobs))[0]?.status).toBe("completed");
  await enqueueCloudflareWorkers(db, { organizationId: org, id });
  await run();
  expect(uploads).toHaveLength(1);
  await providers.testConnection(owner, org, {}, id);
  expect((await run()).status).toBe("completed");
  expect(reads).toHaveLength(5);
  expect(uploads).toHaveLength(2);
  expect((await config()).workerEndpoint).toBe(providerWebhookUrl(staging, id));
  expect((await providers.get(owner, org, id)).capabilities.send).toBe(false);
  await providers.update(owner, org, id, { enabled: false });
});

test("public address edits reconcile managed receivers, including reset, only after a successful upload", async () => {
  const settings = new ConfigService(db, authz);
  const save = (publicUrl: string | null) => settings.updateSystemSettings(owner, { publicUrl }, origin);
  const { id, setup, remote, config, run, endpoint, uploads, enqueue } = await fixture();
  await setup.cloudflareConnect(owner, org, { connectionId: id });
  const pending = () => db.select().from(backgroundJobs).where(eq(backgroundJobs.status, "pending"));
  await save(origin + "/");
  await save("http://insecure.example.org");
  await save("https://localhost");
  expect(await pending()).toHaveLength(0);
  await enqueue();
  await run();
  expect((await config()).workerEndpoint).toBe(endpoint);
  const next = "https://new.example.org";
  await Promise.all([save(next), save(next + "/")]);
  expect(await pending()).toHaveLength(1);
  remote.reject = true;
  const rejected = await run();
  expect(rejected.lastError).toBe("worker_upload_failed");
  expect((await config()).workerEndpoint).toBe(endpoint);
  remote.reject = false;
  await db.update(backgroundJobs).set({ runAt: new Date(0) }).where(eq(backgroundJobs.id, rejected.id));
  await run();
  const moved = providerWebhookUrl(next, id);
  expect(remote.source).toBe(generateCloudflareEmailWorker({ endpoint: moved }));
  expect((await config()).workerEndpoint).toBe(moved);
  await save(null);
  await run();
  expect((await config()).workerEndpoint).toBe(endpoint);
  remote.source = generateCloudflareEmailWorker({ endpoint: providerWebhookUrl("https://custom.example.org", id) });
  await save(next);
  await run();
  expect((await config()).workerIssue).toBe("worker_customized");
  expect(uploads).toHaveLength(4);
  await save(null);
  await run();
  expect((await config()).workerEndpoint).toBe(endpoint);
});

test("reconciliation upgrades the deployed 2101a4e script and its stored version", async () => {
  const { id, endpoint, remote, config, uploads, run } = await fixture();
  const version = "17288ec128928bae4393902e347c61cb458fd20925533ae77549d8fb61d32538";
  const previous = { ...await config(), workerVersion: version, workerEndpoint: endpoint };
  await db.update(providerConnections).set({ encryptedConfig: previous }).where(eq(providerConnections.id, id));
  remote.source = String.raw`// OpenAgentInbox Worker sha256:${version}
const endpoint = ${JSON.stringify(endpoint)};
const encoder = new TextEncoder();
const hex = (value) => Array.from(new Uint8Array(value), (byte) => byte.toString(16).padStart(2, '0')).join('');

export default {
  async email(message, env) {
    if (message.rawSize > 26214400) return message.setReject("Message exceeds the allowed size");
    const raw = await new Response(message.raw).arrayBuffer();
    if (raw.byteLength > 26214400) return message.setReject("Message exceeds the allowed size");
    const timestamp = String(Math.floor(Date.now() / 1000));
    const digest = hex(await crypto.subtle.digest('SHA-256', raw));
    const key = await crypto.subtle.importKey('raw', encoder.encode(env.OAI_WEBHOOK_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const signed = [timestamp, message.from, message.to, new URL(endpoint).pathname, digest].join('\n');
    const signature = hex(await crypto.subtle.sign('HMAC', key, encoder.encode(signed)));
    const headers = {
      'content-type': 'message/rfc822',
      'x-oai-timestamp': timestamp,
      'x-oai-from': message.from,
      'x-oai-to': message.to,
      'x-oai-signature': signature,
    };
    for (const delay of [150, 300, 0]) {
      const response = await fetch(endpoint, {
        method: "POST", headers, body: raw, redirect: "manual", signal: AbortSignal.timeout(10000),
      }).catch(() => null);
      await response?.body?.cancel().catch(() => {});
      if (response?.ok) return;
      if (response && response.status >= 400 && response.status < 500 && ![408, 425, 429].includes(response.status)) {
        return message.setReject("Recipient server rejected the message");
      }
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    }
    throw new Error("OpenAgentInbox did not accept the email");
  },
};
`;
  await enqueueCloudflareWorkers(db);
  expect((await run()).status).toBe("completed");
  expect(uploads.map(upload => upload.source)).toEqual([generateCloudflareEmailWorker({ endpoint })]);
  expect(await config()).toMatchObject({ workerVersion: WORKER_VERSION, workerEndpoint: endpoint });
});

test("rejected uploads back off, preserve the old version and show receiving attention on exhaustion", async () => {
  const { id, providers, uploads, enqueue, run, remote, config } = await fixture();
  remote.reject = true;
  await enqueue();
  for (const attempt of [1, 2, 3]) {
    const now = Date.now();
    const job = await run();
    expect(uploads).toHaveLength(attempt);
    expect(job.attempts).toBe(attempt);
    expect(job.lastError).toBe("worker_upload_failed");
    expect((await config()).workerVersion).toBeUndefined();
    if (attempt < 3) {
      expect(job.status).toBe("pending");
      expect(job.runAt.getTime()).toBeGreaterThanOrEqual(now + 30000 * attempt);
      expect((await config()).workerIssue).toBeUndefined();
      await enqueue();
      await db.update(backgroundJobs).set({ runAt: new Date(0) }).where(eq(backgroundJobs.id, job.id));
    } else expect(job.status).toBe("failed");
  }
  expect(await providers.get(owner, org, id)).toMatchObject({ health: "unhealthy", workerIssue: "worker_upload_failed" });
  remote.reject = false;
  await enqueue();
  expect((await run()).status).toBe("completed");
  expect((await config()).workerVersion).toBe(WORKER_VERSION);
  expect((await providers.get(owner, org, id)).workerIssue).toBeUndefined();
});

test("domain recheck preserves customized code including a stale marker and reports attention", async () => {
  const { id, providers, uploads, run, remote, endpoint, config, cloudflareFetch } = await fixture();
  remote.source = generateCloudflareEmailWorker({ endpoint }) + "// local edit";
  const dns = { resolveNs: async () => [], resolveMx: async () => [], resolveTxt: async () => [], resolveCname: async () => [] };
  const domainsService = new DomainService(db, authz, { dns });
  const setup = new DomainSetupService(db, authz, providers, domainsService, {
    dns, confirmationSecret: encryptionKey, fetch: cloudflareFetch, publicOrigin: async () => origin,
  });
  await db.insert(domains).values({ id: "domain", organizationId: org, name: "custom.example.org", receiveProviderId: id });
  // Opening the setup screen checks without preparing. It must not ask to move the Worker.
  await setup.check(owner, org, "domain", undefined, false);
  const repoints = async () => (await db.select().from(backgroundJobs))
    .filter(job => job.payload.providerId === id).map(job => job.payload.authorizedOrigin);
  expect(await repoints()).toEqual([undefined]);
  await run();
  await setup.check(owner, org, "domain");
  expect(await repoints()).toEqual([undefined, origin]);
  await run();
  expect(uploads).toHaveLength(0);
  expect((await config()).workerVersion).toBeUndefined();
  expect(await providers.get(owner, org, id)).toMatchObject({ health: "unhealthy", workerIssue: "worker_customized" });
  expect((await setup.view(owner, org, "domain")).services.receiving).toMatchObject({ status: "action", workerIssue: "worker_customized" });
});

test("explicit setup only records the version and endpoint after a successful upload", async () => {
  const { id, setup, remote, config, endpoint } = await fixture();
  remote.reject = true;
  expect((await setup.cloudflareConnect(owner, org, { connectionId: id })).status).toBe("partial");
  expect((await config()).workerVersion).toBeUndefined();
  remote.reject = false;
  expect((await setup.cloudflareConnect(owner, org, { connectionId: id })).status).toBe("completed");
  expect(await config()).toMatchObject({ workerVersion: WORKER_VERSION, workerEndpoint: endpoint });
});

test("a self-consistent marker alone cannot authorize replacement of custom code", async () => {
  const { remote, endpoint, enqueue, run, uploads, config } = await fixture();
  const body = "export default { async email() {} };\n";
  const digest = new Bun.CryptoHasher("sha256").update(body).digest("hex");
  remote.source = `// OpenAgentInbox Worker sha256:${digest}\nconst endpoint = ${JSON.stringify(endpoint)};\n${body}`;
  await enqueue();
  await run();
  expect(uploads).toHaveLength(0);
  expect((await config()).workerIssue).toBe("worker_customized");
});

test("a stale reconciliation job cannot downgrade a newer deployment during rollout", async () => {
  const { id, remote, endpoint, enqueue, run, uploads, config, reads } = await fixture();
  await enqueue();
  const body = generateCloudflareEmailWorker({ endpoint }).split("\n").slice(2).join("\n") + "// next release\n";
  const version = new Bun.CryptoHasher("sha256").update(body).digest("hex");
  remote.source = `// OpenAgentInbox Worker sha256:${version}\nconst endpoint = ${JSON.stringify(endpoint)};\n${body}`;
  const newer = { ...await config(), workerVersion: version, workerEndpoint: endpoint };
  await db.update(providerConnections).set({ encryptedConfig: newer }).where(eq(providerConnections.id, id));
  await run();
  expect(uploads).toHaveLength(0);
  expect(reads).toHaveLength(0);
  expect(await config()).toEqual(newer);
  expect(CLOUDFLARE_WORKER_JOB).toContain(WORKER_VERSION);
});

test("a production recheck cannot repoint the Worker on a staging copy", async () => {
  const { providers, setup, id, endpoint, instance, run, uploads, config } = await fixture();
  await setup.cloudflareConnect(owner, org, { connectionId: id });
  await providers.testConnection(owner, org, {}, id);
  instance.origin = "https://staging.example.org";
  await run();
  expect((await config()).workerEndpoint).toBe(endpoint);
  expect(uploads).toHaveLength(1);
});

for (const failure of ["lost response", "rollback", "custom edit"]) {
  test(`reconciles an interrupted Worker upload after a ${failure}`, async () => {
    const { providers, setup, id, endpoint, instance, remote, run, config, uploads } = await fixture();
    await setup.cloudflareConnect(owner, org, { connectionId: id });
    instance.origin = "https://second.example.org";
    remote.loseResponse = failure !== "rollback";
    await providers.testConnection(owner, org, {}, id);
    if (failure === "rollback") await db.execute(sql`alter table provider_connections add constraint simulate_rollback
      check ((encrypted_config ->> 'workerEndpoint') not like 'https://second.example.org/%') not valid`);
    const retry = await run().finally(async () => {
      if (failure === "rollback") await db.execute(sql`alter table provider_connections drop constraint simulate_rollback`);
    });
    expect(retry.status).toBe("pending");
    expect(await config()).toMatchObject({ workerEndpoint: endpoint, pendingWorkerEndpoint: providerWebhookUrl(instance.origin, id) });
    expect(remote.source).toBe(generateCloudflareEmailWorker({ endpoint: providerWebhookUrl(instance.origin, id) }));
    remote.loseResponse = false;
    if (failure === "custom edit") remote.source += "// edited after upload";
    if (failure === "rollback") {
      instance.origin = "https://third.example.org";
      await providers.testConnection(owner, org, {}, id);
    } else {
      await db.update(backgroundJobs).set({ runAt: new Date(0) }).where(eq(backgroundJobs.id, retry.id));
    }
    await run();
    if (failure === "custom edit") {
      expect((await config()).workerIssue).toBe("worker_customized");
      expect(uploads).toHaveLength(2);
      return;
    }
    expect((await config()).workerEndpoint).toBe(providerWebhookUrl(instance.origin, id));
    expect((await config()).pendingWorkerEndpoint).toBeUndefined();
    expect((await config()).workerIssue).toBeUndefined();
    expect(uploads).toHaveLength(failure === "rollback" ? 3 : 2);
    if (failure === "rollback") {
      await db.update(backgroundJobs).set({ runAt: new Date(0) }).where(eq(backgroundJobs.id, retry.id));
      await run();
      expect(uploads).toHaveLength(3);
    }
  });
}

test("a worker using the previous reconciliation protocol cannot claim a recheck", async () => {
  const { providers, id, run } = await fixture();
  await providers.testConnection(owner, org, {}, id);
  const old = await claimBackgroundJob(db, { workerId: "previous", leaseMs: 60_000,
    jobTypes: [`cloudflare.worker.reconcile.${WORKER_VERSION}`] });
  expect(old).toBeFalsy();
  await run();
});
