import { expect, test } from "bun:test";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import { Readable } from "node:stream";
import { NotFoundError } from "@openagentinbox/shared";
import { createOutboundProvider, ProviderError } from "../src";

const fields = { transport: "smtp", accountId: "test", apiToken: "test" };
const message = { from: "a@example.org", to: ["b@example.org"], subject: "test", idempotencyKey: "key" };

test("SMTP rejects oversized MIME before DNS or storage", async () => {
  let touched = false;
  const relay = createOutboundProvider("cloudflare", fields, {
    resolver: async () => { touched = true; return []; },
  });
  await expect(relay.send({
    ...message, raw: { size: 25 * 1024 * 1024 + 1, open() { touched = true; return Buffer.alloc(0); } },
  })).rejects.toMatchObject({ outcome: "permanent", responseCode: "message_too_large" });
  expect(touched).toBe(false);
});

test.each([
  ["lookup failure", async () => { throw new Error("DNS unavailable"); }],
  ["private address", async () => [{ address: "198.18.0.33", family: 4 }]],
])("SMTP relay %s stays retryable without opening storage", async (_, resolver) => {
  let opened = false;
  const relay = createOutboundProvider("cloudflare", fields, { resolver });
  await expect(relay.send({
    ...message, raw: { size: 1, open() { opened = true; return Buffer.alloc(1); } },
  })).rejects.toMatchObject({ outcome: "temporary", responseCode: "DNSLookupFailed" });
  expect(opened).toBe(false);
});

for (const scenario of ["success", "lost response", "read error", "missing", "short", "long", "cancel", "stall",
  "auth 454", "disconnect", "early success"]) {
  test(`Cloudflare SMTP DATA — ${scenario}`, async () => {
    const job = new AbortController();
    const closed = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const lines: string[] = [];
    const server = createServer(socket => {
      socket.on("close", () => closed.resolve());
      socket.on("error", () => socket.destroy());
      socket.write("220 localhost\r\n");
      let data = false;
      let pending = "";
      socket.on("data", chunk => {
        pending += chunk.toString();
        const rows = pending.split("\r\n");
        pending = rows.pop()!;
        for (const line of rows) {
          if (data) {
            lines.push(line);
            started.resolve();
            if (lines.length === 3 && scenario === "disconnect") socket.destroy();
            if (lines.length === 3 && scenario === "early success") socket.write("250 accepted\r\n");
            if (scenario === "cancel") job.abort();
            if (line === ".") {
              if (scenario === "lost response") socket.destroy();
              else socket.write("250 accepted\r\n");
            }
          } else if (line.startsWith("EHLO") && scenario === "auth 454") {
            socket.write("250-localhost\r\n250 AUTH PLAIN\r\n");
          } else if (line.startsWith("AUTH")) {
            socket.write("454 temporary failure\r\n");
          } else if (line === "DATA") {
            data = true;
            socket.write("354 send message\r\n");
          } else socket.write("250 OK\r\n");
        }
      });
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as { port: number };
    const relay = createOutboundProvider("cloudflare", fields, {
      sendIdleMs: scenario === "stall" ? 200 : 2000,
      resolver: async () => [{ address: "8.8.8.8", family: 4 }],
      smtpGetSocket(_, done) {
        const connection = connect(port, "127.0.0.1", () => done(null, { connection, secured: true }));
      },
    });
    const first = Buffer.from("Subject: test\r\n\r\n.\r\n");
    const source = new Readable({ read() {} });
    source.push(first);
    // Fail only once the server has actually received message bytes.
    void started.promise.then(() => {
      if (scenario === "read error") source.destroy(new Error("storage read failed"));
      else if (scenario === "missing") source.destroy(new NotFoundError());
      else if (!["cancel", "stall", "disconnect", "early success"].includes(scenario)) {
        source.push(Buffer.from(scenario === "short" ? "x" : scenario === "long" ? "xyz" : "xy"));
        source.push(null);
      }
    });
    try {
      const submission = relay.send({
        ...message, signal: job.signal, raw: { size: first.length + 2, open: () => source },
      });
      if (scenario === "success") expect((await submission).accepted).toEqual(message.to);
      else if (scenario === "auth 454") {
        await expect(submission).rejects.toMatchObject({ outcome: "temporary", responseCode: "454" });
        expect(lines).toHaveLength(0);
        return;
      } else if (scenario === "disconnect") await expect(submission).rejects.toMatchObject({ outcome: "temporary" });
      else if (scenario === "early success") await expect(submission).rejects.toMatchObject({
        outcome: "unknown", responseCode: "premature_success",
      });
      else if (scenario === "lost response") await expect(submission).rejects.toMatchObject({ outcome: "unknown" });
      else if (scenario === "missing") await expect(submission).rejects.toBeInstanceOf(NotFoundError);
      else if (scenario === "cancel" || scenario === "stall") await expect(submission).rejects.toBeInstanceOf(ProviderError);
      else await expect(submission).rejects.toMatchObject({
        outcome: "temporary", responseCode: "storage_unavailable", requiresIdempotency: false,
      });
      await closed.promise;
      expect(source.destroyed).toBe(true);
      expect(lines.slice(0, 3)).toEqual(["Subject: test", "", ".."]);
      if (scenario === "success" || scenario === "lost response") expect(lines.slice(3)).toEqual(["xy", "."]);
      else expect(lines).not.toContain(".");
    } finally {
      server.close();
      source.destroy();
    }
  });
}

// Nodemailer buffers small MIME before the server authorizes DATA.
for (const [scenario, size, outcome] of [
  ["drop before 354", 100, "temporary"], ["drop after 354", 100, "unknown"],
  ["354 with 250", 100, "accepted"],
  // Larger than any socket buffer, so the early reply arrives before the terminating dot is written.
  ["354 with 250", 20_000_000, "unknown"],
] as const) {
  test(`Cloudflare SMTP buffered message — ${scenario}, ${size} bytes`, async () => {
    let received = "";
    const closed = Promise.withResolvers<void>();
    const server = createServer(socket => {
      socket.on("error", () => socket.destroy());
      socket.on("close", () => closed.resolve());
      socket.write("220 localhost\r\n");
      let data = false;
      socket.on("data", chunk => {
        if (data) {
          received += chunk.toString();
          if (scenario === "drop after 354") socket.destroy();
        } else if (chunk.toString() === "DATA\r\n") {
          data = true;
          // Let the sender finish reading the source first.
          setTimeout(() => {
            if (scenario === "drop before 354") socket.destroy();
            else socket.write("354 send\r\n" + (scenario === "354 with 250" ? "250 accepted\r\n" : ""));
          }, 50);
        } else socket.write("250 OK\r\n");
      });
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as { port: number };
    const relay = createOutboundProvider("cloudflare", fields, {
      sendIdleMs: 2000,
      resolver: async () => [{ address: "8.8.8.8", family: 4 }],
      smtpGetSocket(_, done) {
        const connection = connect(port, "127.0.0.1", () => done(null, { connection, secured: true }));
      },
    });
    const raw = Buffer.from("Subject: test\r\n\r\n" + "x".repeat(size) + "\r\n");
    try {
      const submission = relay.send({ ...message, raw: { size: raw.length, open: () => raw } });
      if (outcome === "accepted") {
        // The early reply is harmless only because the complete message still arrives.
        expect((await submission).accepted).toEqual(message.to);
        await closed.promise;
        expect(received).toBe(raw + ".\r\n");
      } else await expect(submission).rejects.toMatchObject({ outcome });
    } finally {
      server.close();
    }
  });
}