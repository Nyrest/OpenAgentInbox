import { expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { MAIL_DECIDE_JOB, SearchService, type AutomationDraft } from "@openagentinbox/core";
import {
  automationRuns, claimBackgroundJob, createDbClient, domains, inboxes, member, organization,
  providerConnections, runMigrations, user,
} from "@openagentinbox/db";
import { loadServerEnv, type ActorContext } from "@openagentinbox/shared";
import * as http from "@openagentinbox/shared/pinned-http";
import { createAttachmentStorage } from "@openagentinbox/storage";
import { startS3Fixture, storageBucket } from "../lib/live-e2e-fixtures/services";
import { closeWebRuntime, getWebRuntime } from "../lib/runtime.server";

test("web preview and decision worker decrypt using the injected runtime secret alone", async () => {
  const fixture = startS3Fixture();
  const { db, close } = createDbClient({ pglite: new PGlite() });
  const env = loadServerEnv({
    S3_ENDPOINT: fixture.server.url.origin, S3_REGION: "us-east-1", S3_BUCKET: storageBucket,
    S3_ACCESS_KEY_ID: "fixture", S3_SECRET_ACCESS_KEY: "fixture", S3_FORCE_PATH_STYLE: "true",
    BETTER_AUTH_SECRET: randomBytes(32).toString("hex"), BETTER_AUTH_URL: "http://localhost:3000",
    DATABASE_URL: "postgresql://localhost/fixture",
  });
  const storage = createAttachmentStorage(env);
  const previous = process.env.BETTER_AUTH_SECRET;
  delete process.env.BETTER_AUTH_SECRET;
  const request = spyOn(http, "pinnedHttpRequest").mockImplementation(async (_, options) => {
    if (options.headers?.Authorization !== "Bearer runtime-fixture") return new Response(null, { status: 401 });
    const keys = Object.keys(JSON.parse(options.body!).questions);
    return Response.json({ answers: Object.fromEntries(keys.map(key => [key, { noul: 0.97 }])) });
  });
  try {
    await runMigrations(db);
    const organizationId = "org", inboxId = "inbox", providerConnectionId = "provider";
    const actor: ActorContext = { userId: "admin", credential: "session", scopes: [] };
    await db.insert(user).values({ id: "admin", role: "admin", email: "admin@example.org", name: "Admin" });
    await db.insert(organization).values({ id: organizationId, slug: "org", name: "Fixture" });
    await db.insert(member).values({ id: "member", organizationId, userId: "admin", role: "owner" });
    await db.insert(providerConnections).values({
      id: providerConnectionId, organizationId, name: "Fixture", driver: "resend", encryptedConfig: { encrypted: "fixture" },
    });
    await db.insert(domains).values({ id: "domain", organizationId, name: "example.org", status: "verified", receiveProviderId: providerConnectionId });
    await db.insert(inboxes).values({ id: inboxId, domainId: "domain", organizationId, email: "inbox@example.org" });
    const runtime = await getWebRuntime({ env, infrastructure: { db, storage } });
    const settings = new SearchService(db, runtime.authz, {
      encryptionKey: env.BETTER_AUTH_SECRET, resolveHostname: async () => [{ address: "8.8.8.8", family: 4 }],
    });
    await settings.saveAIModel(actor, { kind: "decision", provider: "systemone", apiKey: "runtime-fixture" });
    const ingest = (providerMessageKey: string) => runtime.messages.ingest({
      organizationId, inboxId, providerConnectionId, providerMessageKey,
      raw: Buffer.from("From: sender@example.net\r\nSubject: Newsletter\r\n\r\nNews"),
    });
    const automation: AutomationDraft = {
      name: "News", inboxIds: [inboxId], actions: [{ id: "s", type: "star" }],
      trigger: { match: "conditions", root: { type: "group", combinator: "and", children: [
        { type: "condition", field: "email", operator: "ai", value: "Newsletter?" },
      ] } },
    };
    expect((await ingest("preview")).status).toBe("received");
    expect((await runtime.automations.preview(actor, organizationId, { automation }))[0]?.conditions[0]?.probability).toBe(0.97);
    await runtime.automations.create(actor, organizationId, automation);
    expect((await ingest("worker")).status).toBe("deferred");
    const job = await claimBackgroundJob(db, { workerId: "fixture", jobTypes: [MAIL_DECIDE_JOB], leaseMs: 60_000 });
    await runtime.messages.processDecision(job!);
    expect(await db.select().from(automationRuns)).toMatchObject([{ status: "applied" }]);
    expect(request).toHaveBeenCalledTimes(2);
  } finally {
    request.mockRestore();
    if (previous !== undefined) process.env.BETTER_AUTH_SECRET = previous;
    await closeWebRuntime();
    await close();
    await fixture.server.stop(true);
  }
}, 30_000);
