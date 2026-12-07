import { expect, test } from "bun:test";
import { once } from "node:events";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { NotFoundError } from "@openagentinbox/shared";
import { createAttachmentStorage, MemoryStreamingStorage, S3AttachmentStorage, STORAGE_CACHE_TTL_MS } from "./index";

const storageEnvironment = (endpoint: string) => ({
  S3_ENDPOINT: endpoint, S3_REGION: "us-east-1", S3_BUCKET: "attachments",
  S3_ACCESS_KEY_ID: "test-access", S3_SECRET_ACCESS_KEY: "test-secret", S3_FORCE_PATH_STYLE: true,
});

test("downloads the requested S3 byte range and rejects an unexpected full response", async () => {
  const requests: Array<string | null> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      requests.push(request.headers.get("range"));
      return new URL(request.url).pathname.endsWith("/range")
        ? new Response("bc", { status: 206, headers: { "content-range": "bytes 1-2/6", "content-length": "2" } })
        : new Response("abcdef", { headers: { "content-length": "6" } });
    },
  });
  try {
    const storage = createAttachmentStorage(storageEnvironment(server.url.origin));
    const options = { range: { start: 1, end: 2 } };
    expect(await new Response(await storage.download("range", options)).text()).toBe("bc");
    await expect(storage.download("ignored-range", options)).rejects.toThrow("unexpected byte range");
    expect(requests).toEqual(["bytes=1-2", "bytes=1-2"]);
  } finally {
    await server.stop(true);
  }
});

test("times out stalled downloads and closes the origin response on cancellation", async () => {
  const closed = new Map(["stalled", "cancelled"].map((key) => [key, Promise.withResolvers<void>()]));
  const server = createServer((request, response) => {
    response.writeHead(200, { "content-length": "2" });
    response.write("a");
    const key = new URL(request.url ?? "", "http://localhost").pathname.split("/").at(-1) ?? "";
    response.once("close", () => closed.get(key)?.resolve());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");
    const storage = new S3AttachmentStorage(storageEnvironment(`http://127.0.0.1:${address.port}`), 1000);
    const stalled = (await storage.download("stalled")).getReader();
    expect(await stalled.read()).toMatchObject({ value: Uint8Array.of(97), done: false });
    await expect(stalled.read()).rejects.toMatchObject({ name: "TimeoutError" });
    const cancelled = (await storage.download("cancelled")).getReader();
    expect((await cancelled.read()).done).toBe(false);
    await cancelled.cancel();
    await Promise.all(Array.from(closed.values(), ({ promise }) => promise));
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("sweeps a bounded staging page without removing recent, unrelated, or malformed keys", async () => {
  const expired = "incoming/00000000-0000-0000-0000-000000000000.eml";
  const current = "incoming/11111111-1111-1111-1111-111111111111.eml";
  const extra = ["incoming/keep.txt", "mail/org/inbox/raw/123.eml"];
  let deleteBody = "";
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const { searchParams } = new URL(request.url);
      if (request.method === "POST" && searchParams.has("delete")) {
        deleteBody = await request.text();
        return new Response(`<DeleteResult><Error><Key>${expired}</Key><Code>AccessDenied</Code></Error></DeleteResult>`);
      }
      expect(searchParams.get("prefix")).toBe("incoming/");
      expect(searchParams.get("max-keys")).toBe("100");
      if (searchParams.get("start-after") === extra.at(-1)) return new Response("<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>");
      const contents = [expired, current, ...extra].map((key) =>
        `<Contents><Key>${key}</Key><LastModified>${key === current ? "2026-06-01" : "2026-04-01"}T00:00:00Z</LastModified></Contents>`);
      return new Response(`<ListBucketResult><IsTruncated>true</IsTruncated>${contents.join("")}</ListBucketResult>`);
    },
  });
  try {
    const storage = createAttachmentStorage(storageEnvironment(server.url.origin));
    const cutoff = new Date("2026-05-01T00:00:00Z");
    const { next, failures } = await storage.deleteExpiredInboundStaging(cutoff);
    expect(next).toBe(extra.at(-1)!);
    expect(failures).toBe(1);
    expect(deleteBody).toContain(`<Key>${expired}</Key>`);
    for (const key of [current, ...extra]) expect(deleteBody).not.toContain(key);
    expect(await storage.deleteExpiredInboundStaging(cutoff, next)).toEqual({ next: undefined, failures: 0 });
  } finally {
    await server.stop(true);
  }
});

test("stores avatar images and misses separately and expires them without touching mail objects", async () => {
  const id = "a".repeat(64);
  const other = "b".repeat(64);
  const image = `cache/avatars/images/${id}`;
  const miss = `cache/avatars/misses/${id}`;
  const archive = "mail/org/inbox/raw/original.eml";
  const now = new Date();
  const objects = new Map([[archive, { body: Buffer.from("mail"), type: "message/rfc822", modified: new Date(0) }]]);
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      const key = pathname.slice("/attachments/".length);
      if (request.method === "PUT") {
        objects.set(key, { body: Buffer.from(await request.arrayBuffer()), type: request.headers.get("content-type")!, modified: now });
        return new Response(null);
      }
      if (searchParams.has("delete")) {
        const body = await request.text();
        for (const name of objects.keys()) if (body.includes(`<Key>${name}</Key>`)) objects.delete(name);
        return new Response("<DeleteResult />");
      }
      if (searchParams.has("list-type")) {
        const contents = [...objects].map(([name, object]) =>
          `<Contents><Key>${name}</Key><LastModified>${object.modified.toISOString()}</LastModified></Contents>`);
        return new Response(`<ListBucketResult><IsTruncated>false</IsTruncated>${contents.join("")}</ListBucketResult>`);
      }
      const object = objects.get(key);
      if (!object) return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
      return new Response(object.body, { headers: {
        "content-type": object.type, "content-length": String(object.body.byteLength), "last-modified": object.modified.toUTCString(),
      } });
    },
  });
  try {
    const storage = createAttachmentStorage(storageEnvironment(server.url.origin));
    await storage.writeCache("avatars", id, Uint8Array.of(1, 2), "image/png");
    await storage.writeCache("avatar-misses", id, new Uint8Array(), "application/octet-stream");
    expect([...objects.keys()]).toEqual([archive, image, miss]);
    const imageEntry = await storage.readCache("avatars", id);
    expect(imageEntry?.bytes).toEqual(Uint8Array.of(1, 2));
    expect(imageEntry?.expiresAt).toBe(Math.floor(now.getTime() / 1000) * 1000 + STORAGE_CACHE_TTL_MS.avatars);
    expect((await storage.readCache("avatar-misses", id))?.bytes.byteLength).toBe(0);
    expect(await storage.readCache("avatars", other)).toBeNull();
    objects.get(miss)!.modified = new Date(now.getTime() - STORAGE_CACHE_TTL_MS["avatar-misses"] - 1000);
    expect(await storage.readCache("avatar-misses", id)).toBeNull();
    expect(await storage.deleteExpiredCache("avatar-misses")).toEqual({ failures: 0, next: undefined });
    expect([...objects.keys()]).toEqual([archive, image]);
  } finally {
    await server.stop(true);
  }
});

test("streams chunks independently, returns metadata and supports idempotent deletion", async () => {
  const storage = new MemoryStreamingStorage();
  const pieces = [Uint8Array.of(1, 2), Uint8Array.of(3), Uint8Array.of(4, 5, 6)];
  let next = 0;
  const upload = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = pieces[next++];
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    },
  });
  await expect(storage.checkReady()).resolves.toBeUndefined();
  const metadata = await storage.upload("test", upload, { contentType: "application/octet-stream" });
  expect(metadata).toMatchObject({ key: "test", sizeBytes: 6, contentType: "application/octet-stream" });
  expect(await storage.headObject("test")).toEqual(metadata);
  const download = (await storage.download("test")).getReader();
  for (const chunk of pieces) expect((await download.read()).value).toEqual(chunk);
  expect((await download.read()).done).toBe(true);
  const range = await storage.download("test", { range: { start: 1, end: 4 } });
  expect(await new Response(range).bytes()).toEqual(Uint8Array.of(2, 3, 4, 5));
  await storage.delete("test");
  await storage.delete("test");
  expect(await storage.headObject("test")).toBeNull();
  await expect(storage.download("test")).rejects.toBeInstanceOf(NotFoundError);
});

test("accepts Node streams and retains the previous value on a failed upload", async () => {
  const storage = new MemoryStreamingStorage();
  await storage.upload("test", Readable.from([Buffer.from("old")]));
  const upload = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Uint8Array.of(1));
      controller.error(new Error("Source failed"));
    },
  });
  await expect(storage.upload("test", upload)).rejects.toThrow("Source failed");
  expect(await new Response(await storage.download("test")).text()).toBe("old");
});

test("checks bucket readiness again when the storage credentials cannot create a bucket", async () => {
  const methods: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      methods.push(request.method);
      if (request.method === "PUT") return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
      return new Response(null, { status: methods.length === 1 ? 404 : 200 });
    },
  });
  try {
    await createAttachmentStorage(storageEnvironment(server.url.origin)).ensureBucket();
    expect(methods).toEqual(["HEAD", "PUT", "HEAD"]);
  } finally {
    await server.stop(true);
  }
});

test("initializes the bucket idempotently and starts multipart upload before consuming the full stream", async () => {
  const mib = 1024 * 1024;
  const total = 33;
  let produced = 0;
  let producedAtFirstPart = total;
  let bucketCreates = 0;
  const parts: number[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      if (pathname === "/attachments/") {
        if (request.method === "HEAD") return new Response(null, { status: bucketCreates ? 200 : 404 });
        if (request.method === "PUT") {
          bucketCreates++;
          return new Response(null, { status: 200 });
        }
      }
      if (pathname === "/attachments/large") {
        if (searchParams.has("uploads")) {
          return new Response("<InitiateMultipartUploadResult><UploadId>stream-test</UploadId></InitiateMultipartUploadResult>");
        }
        if (request.method === "PUT" && searchParams.has("partNumber")) {
          producedAtFirstPart = Math.min(producedAtFirstPart, produced);
          parts.push((await request.arrayBuffer()).byteLength / mib);
          return new Response(null, { headers: { etag: '"part-etag"' } });
        }
        if (request.method === "POST" && searchParams.has("uploadId")) {
          return new Response('<CompleteMultipartUploadResult><ETag>"uploaded"</ETag></CompleteMultipartUploadResult>');
        }
      }
      return new Response(null, { status: 400 });
    },
  });
  try {
    const storage = createAttachmentStorage(storageEnvironment(server.url.origin));
    await storage.ensureBucket();
    await storage.ensureBucket();
    expect(bucketCreates).toBe(1);

    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (produced === total) controller.close();
        else {
          produced++;
          controller.enqueue(new Uint8Array(mib));
        }
      },
    });
    const metadata = await storage.upload("large", stream);
    expect(metadata.sizeBytes).toBe(total * mib);
    expect(parts.sort((a, b) => a - b)).toEqual([1, 8, 8, 8, 8]);
    expect(producedAtFirstPart).toBeLessThan(total);
  } finally {
    await server.stop(true);
  }
}, 15000);
