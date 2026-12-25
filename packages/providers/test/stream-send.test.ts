import { expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { once } from "node:events";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { Readable } from "node:stream";
import { SESv2Client } from "@aws-sdk/client-sesv2";
import { NotFoundError } from "@openagentinbox/shared";
import { createOutboundProvider, type SizedSource } from "../src";

const paths = ["resend", "cloudflare", "cloudflareRaw", "ses", "sesRaw"] as const;
type Path = typeof paths[number];
const fields = {
  apiKey: "test", apiToken: "test", accountId: "test", region: "us-east-1",
  accessKeyId: "fixture", secretAccessKey: "secret", sessionToken: "session",
};
const subject = 'こんにちは "00000000-0000-4000-8000-000000000000" __attachment_0__ AA+/AA+/AA+/AA+/AA+/AA+/AA+/AA+/';
const from = "from@example.test", to = ["to@example.test"];
const message = { from, to, subject, idempotencyKey: "key" };
const raw = (path: Path) => path.endsWith("Raw");
const ses = (path: Path) => path.startsWith("ses");
const passes = (path: Path) => ses(path) || raw(path) ? 2 : 1;

function input(path: Path, ...sources: SizedSource[]) {
  return {
    ...message, text: raw(path) ? undefined : "body", raw: sources[0]!,
    attachments: raw(path) ? undefined : sources.map((content, i) => ({ filename: String(i), content })),
  };
}

// A raw loopback HTTP sink also lets us observe incomplete requests after a socket reset.
async function sink(path: Path, idle = 2000, response: "ok" | "stall" | "redirect" | ((socket: Socket) => void) = "ok") {
  let bytes = Buffer.alloc(0), length = 0, calls = 0;
  let socket: Socket | undefined;
  const headers = new Headers();
  const started = Promise.withResolvers<void>(), closed = Promise.withResolvers<void>();
  const server = createServer(connection => {
    socket = connection;
    calls++;
    connection.on("error", () => connection.destroy());
    connection.on("close", () => closed.resolve());
    connection.on("data", chunk => {
      bytes = Buffer.concat([bytes, Buffer.from(chunk)]);
      if (!length) {
        const end = bytes.indexOf("\r\n\r\n");
        if (end < 0) return;
        for (const line of bytes.toString("utf8", 0, end).split("\r\n").slice(1)) {
          const i = line.indexOf(":");
          headers.set(line.slice(0, i), line.slice(i + 1).trim());
        }
        length = Number(headers.get("content-length"));
        bytes = bytes.subarray(end + 4);
      }
      if (bytes.length > 1024) {
        started.resolve();
        if (typeof response === "function") {
          response(connection);
          response = "stall";
        }
      }
      if (bytes.length < length || response === "stall") return;
      if (response === "redirect") {
        connection.end("HTTP/1.1 307 Temporary Redirect\r\nLocation: /other\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        return;
      }
      const json = JSON.stringify({ MessageId: "sent", id: "sent", success: true, result: { message_id: "sent" } });
      connection.end("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: "
        + json.length + "\r\n\r\n" + json);
    });
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  // Exercise the SDK's actual Node request handler, changing only the socket destination.
  const handler = new SESv2Client({ region: fields.region }).config.requestHandler;
  const handle = handler.handle.bind(handler);
  handler.handle = (request, options) => handle(Object.assign(request, { hostname: "127.0.0.1", port, protocol: "http:" }), options);
  const provider = createOutboundProvider(ses(path) ? "ses" : path === "resend" ? "resend" : "cloudflare",
    { ...fields, format: raw(path) ? "raw" : "formatted" }, {
      sendIdleMs: idle, requestHandler: handler, fetch: (_, init) => fetch("http://127.0.0.1:" + port, init),
    });
  return {
    provider, headers, started: started.promise, closed: closed.promise,
    get bytes() { return bytes; }, get calls() { return calls; },
    [Symbol.dispose]() { socket?.destroy(); server.close(); handler.destroy?.(); },
  };
}

function checkSignature(headers: Headers, bytes: Buffer) {
  const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
  const date = headers.get("x-amz-date")!;
  const scope = [date.slice(0, 8), fields.region, "ses", "aws4_request"];
  const authorization = headers.get("authorization")!;
  const signed = authorization.match(/SignedHeaders=([^,]+)/)![1]!;
  expect(signed.split(";")).toContain("content-length");
  expect(signed.split(";")).toContain("x-amz-content-sha256");
  expect(headers.get("x-amz-content-sha256")).toBe(sha(bytes));
  expect(headers.get("x-amz-security-token")).toBe(fields.sessionToken);
  expect(headers.get("user-agent")).toContain("aws-sdk-js");
  expect(headers.has("content-encoding")).toBeFalse();
  const canonicalHeaders = signed.split(";").map(name => name + ":" + headers.get(name) + "\n").join("");
  const canonical = ["POST", "/v2/email/outbound-emails", "", canonicalHeaders, signed, sha(bytes)].join("\n");
  const stringToSign = ["AWS4-HMAC-SHA256", date, scope.join("/"), sha(canonical)].join("\n");
  let key: Buffer = Buffer.from("AWS4" + fields.secretAccessKey);
  for (const value of scope) key = createHmac("sha256", key).update(value).digest();
  const signature = createHmac("sha256", key).update(stringToSign).digest("hex");
  expect(authorization).toBe("AWS4-HMAC-SHA256 Credential=fixture/" + scope.join("/")
    + ", SignedHeaders=" + signed + ", Signature=" + signature);
}

function expected(path: Path, data: Buffer[]) {
  const base = { from, to, subject, text: "body" };
  if (path === "cloudflareRaw") return { from, recipients: to, mime_message: data[0]!.toString() };
  if (!ses(path)) {
    const attachments = data.map((b, i) => {
      const content = b.toString("base64"), filename = String(i);
      return path === "resend" ? { filename, content } : { content, filename, type: "application/octet-stream", disposition: "attachment" };
    });
    return path === "resend" ? { ...base, attachments } : { from, subject, to, text: "body", attachments };
  }
  const Content = raw(path) ? { Raw: { Data: data[0]!.toString("base64") } } : { Simple: {
    Subject: { Data: subject, Charset: "UTF-8" }, Body: { Text: { Data: "body", Charset: "UTF-8" } }, Headers: [],
    Attachments: data.map((b, i) => ({ RawContent: b.toString("base64"), FileName: String(i),
      ContentDisposition: "ATTACHMENT", ContentTransferEncoding: "BASE64" })),
  } };
  return { Content, FromEmailAddress: from, Destination: { ToAddresses: to } };
}

for (const path of paths) {
  const acceptance = { MessageId: "sent", id: "sent", success: true, result: { message_id: "sent" } };
  const retry = { outcome: "temporary", requiresIdempotency: path === "resend" };
  const premature = { ...(path === "resend" ? retry : { outcome: "unknown" }), responseCode: "premature_success" };
  const cases = [
    ["disconnect", 0, "", retry],
    ["gateway", 502, "gateway", retry],
    ["request timeout", 408, "timeout", retry],
    ["invalid JSON", 200, "{", retry],
    ["stalled response", 200, JSON.stringify(acceptance), retry],
    ["premature success", 200, JSON.stringify(acceptance), premature],
    ["success during read failure", 200, JSON.stringify(acceptance), premature],
    ["rejection during read failure", 401, '{"message":"denied"}', {
      outcome: "permanent", responseCode: path.startsWith("cloudflare") ? "cloudflare:401" : "401",
    }],
    ...(ses(path) ? [] : path === "resend"
      ? [["concurrent request", 409, '{"name":"concurrent_idempotent_requests"}', { ...retry, responseCode: "409" }] as const]
      : [["temporary rejection", 400, '{"success":false,"errors":[{"code":10002}]}',
        { ...retry, responseCode: "cloudflare:10002" }] as const]),
  ] as const;
  for (const [name, code, payload, expectedError] of cases) {
    test(path + " before final bytes: " + name, async () => {
      const stream = new Readable({ read() {} });
      stream.push(Buffer.alloc(16384, 65));
      let reads = 0;
      const source = { size: 200000, open: () => ++reads === passes(path) ? stream : Buffer.alloc(200000, 65) };
      const stalled = name === "stalled response";
      using server = await sink(path, stalled ? 250 : 1000, socket => {
        if (!code) return socket.destroy();
        socket.write("HTTP/1.1 " + code + " Response\r\nContent-Type: application/json\r\nContent-Length: "
          + payload.length + "\r\nConnection: close\r\n\r\n" + payload[0]);
        if (name.includes("read failure")) setTimeout(() => stream.destroy(new Error("late read failure")), 20);
        if (!stalled) setTimeout(() => socket.end(payload.slice(1)), 70);
      });
      const start = Date.now();
      await expect(server.provider.send(input(path, source))).rejects.toMatchObject(expectedError);
      if (stalled) expect(Date.now() - start).toBeGreaterThanOrEqual(200);
      expect(stream.destroyed).toBeTrue();
      expect(server.bytes.length).toBeGreaterThan(1024);
      expect(server.bytes.length).toBeLessThan(Number(server.headers.get("content-length")));
      expect(server.calls).toBe(1);
    });
  }

  if (passes(path) === 2) test(path + " withholds suffix if equal-length content changed between passes", async () => {
    using server = await sink(path);
    const versions = ["USD 100", "USD 900"];
    const source = { size: 7, open: () => Buffer.from(versions.shift()!) };
    await expect(server.provider.send(input(path, source))).rejects.toMatchObject({
      outcome: "temporary", responseCode: "storage_unavailable", requiresIdempotency: false,
    });
    expect(versions).toHaveLength(0);
  });

  test(path + " streams byte-identical JSON with exact Content-Length", async () => {
    using server = await sink(path);
    const data = raw(path) ? [Buffer.concat([Buffer.from('\uFEFF🦆\r\n"\\\t\0' + subject), Buffer.from([0xff, 0xc2, 0xf0, 0x9f])])]
      : Array.from({ length: 10 }, (_, i) => Buffer.alloc(i, i + 240));
    const opened: Readable[] = [];
    const order: number[] = [];
    const sources = data.map((b, i) => ({ size: b.length, open() {
      if (opened.some(stream => !stream.destroyed)) throw new Error("concurrent reads");
      const stream = Readable.from(Array.from(b, value => Buffer.from([value])));
      opened.push(stream);
      order.push(i);
      return stream;
    } }));
    expect(await server.provider.send(input(path, ...sources))).toMatchObject({ messageId: "sent" });
    expect(order).toEqual(Array.from({ length: passes(path) }, () => data.map((_, i) => i)).flat());
    expect(opened.every(stream => stream.destroyed)).toBeTrue();
    expect(server.calls).toBe(1);
    expect(server.headers.get("content-length")).toBe(String(server.bytes.length));
    expect(server.headers.has("transfer-encoding")).toBeFalse();
    expect(server.bytes.toString()).toBe(JSON.stringify(expected(path, data)));
    if (ses(path)) checkSignature(server.headers, server.bytes);
  });

  test(path + " preflights encoded size without opening storage or connecting", async () => {
    using server = await sink(path);
    let reads = 0;
    const limit = path.startsWith("cloudflare") ? 25 * 1024 * 1024 : 40_000_000;
    const size = path === "cloudflareRaw" ? limit + 1 : limit * 0.75;
    await expect(server.provider.send(input(path, { size, open() { reads++; return Buffer.alloc(0); } })))
      .rejects.toMatchObject({ message: "Message exceeds provider size limit", outcome: "permanent",
        responseCode: "message_too_large", responseDetail: "Encoded message exceeds " + limit + " bytes" });
    expect(reads).toBe(0);
    expect(server.calls).toBe(0);
  });

  for (const reason of ["error", "short", "long", "missing", "cancel", "stall"]) {
    test(path + " aborts incomplete upload on " + reason, async () => {
      using server = await sink(path, reason === "stall" ? 250 : 2000);
      const job = new AbortController();
      const data = Buffer.alloc(32768, 65);
      const stream = new Readable({ read() {} });
      stream.push(data);
      let reads = 0;
      const source = { size: data.length + 1, open: () => ++reads === passes(path) ? stream : Buffer.concat([data, Buffer.from("x")]) };
      void server.started.then(() => {
        if (reason === "cancel") job.abort();
        if (reason === "error") stream.destroy(new Error("read failed"));
        if (reason === "missing") stream.destroy(new NotFoundError());
        if (reason === "short" || reason === "long") {
          if (reason === "long") stream.push(Buffer.from("xx"));
          stream.push(null);
        }
      });
      const result = server.provider.send({ ...input(path, source), signal: job.signal });
      if (reason === "missing") await expect(result).rejects.toBeInstanceOf(NotFoundError);
      else if (reason === "cancel" || reason === "stall") await expect(result).rejects.toMatchObject({
        outcome: "temporary", requiresIdempotency: false,
      });
      else await expect(result).rejects.toMatchObject({ outcome: "temporary", responseCode: "storage_unavailable", requiresIdempotency: false });
      await server.closed;
      expect(server.calls).toBe(1);
      expect(stream.destroyed).toBeTrue();
      expect(server.bytes.length).toBeGreaterThan(1024);
      expect(server.bytes.length).toBeLessThan(Number(server.headers.get("content-length")));
    });
  }

  test(path + " resets idle timeout on progress", async () => {
    using server = await sink(path, 200);
    const source = { size: 40, open: () => Readable.from((async function* () {
      for (let i = 0; i < 10; i++) { await Bun.sleep(35); yield Buffer.from("abcd"); }
    })()) };
    expect((await server.provider.send(input(path, source))).messageId).toBe("sent");
  });

  test(path + " preserves ambiguous outcome after handover", async () => {
    using server = await sink(path, 250, "stall");
    const result = server.provider.send(input(path, { size: 4, open: () => Buffer.from("abcd") }));
    await expect(result).rejects.toMatchObject({ outcome: path === "resend" ? "temporary" : "unknown",
      requiresIdempotency: path === "resend" });
    expect(server.bytes.length).toBe(Number(server.headers.get("content-length")));
    expect(server.calls).toBe(1);
  });

  if (passes(path) === 2) test(path + " stops before connecting if the first read fails", async () => {
    using server = await sink(path);
    const source = { size: 10, open: () => Readable.from([Buffer.alloc(9)]) };
    await expect(server.provider.send(input(path, source))).rejects.toMatchObject({
      outcome: "temporary", responseCode: "storage_unavailable", requiresIdempotency: false,
    });
    expect(server.calls).toBe(0);
  });

  if (!ses(path)) test(path + " refuses to replay a streaming POST on redirect", async () => {
    using server = await sink(path, 2000, "redirect");
    let reads = 0;
    const source = { size: 3, open() { reads++; return Buffer.from("abc"); } };
    await expect(server.provider.send(input(path, source))).rejects.toThrow();
    expect(reads).toBe(passes(path));
    expect(server.calls).toBe(1);
  });
}

test("send_raw rejects changed escaping even when the stored size is unchanged", async () => {
  for (const change of [["x", "\n"], ["\n", "x"]]) {
    using server = await sink("cloudflareRaw");
    const source = { size: 1, open: () => Buffer.from(change.shift()!) };
    await expect(server.provider.send(input("cloudflareRaw", source))).rejects.toMatchObject({
      outcome: "temporary", responseCode: "storage_unavailable", requiresIdempotency: false,
    });
    expect(change).toHaveLength(0);
  }
});

test("structured mail without attachments keeps the string body", async () => {
  for (const driver of ["cloudflare", "resend", "ses"] as const) {
    let type = "";
    const provider = createOutboundProvider(driver, { ...fields, format: "formatted" }, {
      fetch: async (_, init) => {
        type = typeof init?.body;
        return Response.json({ id: "sent", success: true, result: { message_id: "sent" } });
      },
      requestHandler: { handle: async (request: { body: unknown }) => {
        type = typeof request.body;
        return { response: { statusCode: 200, headers: {}, body: Buffer.from('{"MessageId":"sent"}') } };
      } },
    });
    await provider.send({ ...message, text: "body", raw: { size: 0, open() { throw new Error("unused"); } } });
    expect(type).toBe("string");
  }
});
