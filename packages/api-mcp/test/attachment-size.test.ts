import { expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { AttachmentService, AuthzService } from "@openagentinbox/core";
import { attachments, createDbClient, domains, drafts, inboxes, organization, runMigrations } from "@openagentinbox/db";
import { MemoryStreamingStorage } from "@openagentinbox/storage";
import { createRestHandler, type TransportServices } from "../src";

test("oversized attachment uploads return the same 413 with and without Content-Length", async () => {
  const { db, close } = createDbClient({ pglite: new PGlite() });
  try {
    await runMigrations(db);
    await db.insert(organization).values({ id: "org", name: "Org", slug: "org" });
    await db.insert(domains).values({ id: "domain", organizationId: "org", name: "example.org" });
    await db.insert(inboxes).values({ id: "box", organizationId: "org", domainId: "domain", email: "box@example.org" });
    await db.insert(drafts).values({ id: "draft", inboxId: "box" });
    const authz = new AuthzService(db, {
      verifySession: async () => null, verifyOAuthToken: async () => null,
      verifyApiKey: async () => ({ organizationId: "org", credentialId: "key", scopes: ["drafts:manage"] }),
    });
    const handler = createRestHandler({
      db, authz, attachments: new AttachmentService(db, authz, new MemoryStreamingStorage()),
    } as TransportServices);
    const url = "https://app.example.org/api/v1/inboxes/box/drafts/draft/attachments?filename=file.txt";
    const headers = { "x-api-key": "valid", "content-type": "text/plain" };
    const chunk = new Uint8Array(1024 * 1024);
    const declared = await handler(new Request(url, {
      method: "POST", headers: { ...headers, "content-length": String(41 * chunk.length) },
    }));
    let remaining = 41;
    const body = new ReadableStream<Uint8Array>({ pull(controller) {
      if (remaining--) controller.enqueue(chunk);
      else controller.close();
    } });
    const streamed = await handler(new Request(url, { method: "POST", headers, body }));
    expect(declared.status).toBe(413);
    expect(streamed.status).toBe(413);
    const error = await declared.json();
    expect(error).toMatchObject({ error: { code: "payload_too_large" } });
    expect(await streamed.json()).toEqual(error);
    expect(await db.$count(attachments)).toBe(0);
  } finally {
    await close();
  }
}, 30_000);
