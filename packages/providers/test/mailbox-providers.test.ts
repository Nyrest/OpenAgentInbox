import { expect, test } from "bun:test";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer as tcpServer, type Server, type Socket } from "node:net";
import { createSecureContext, createServer as tlsServer, TLSSocket } from "node:tls";
import { Readable } from "node:stream";
import { createInboundProvider, createOutboundProvider } from "../src";

const cert = readFileSync(new URL("./fixtures/loopback-cert.pem", import.meta.url), "utf8");
const key = readFileSync(new URL("./fixtures/loopback-key.pem", import.meta.url), "utf8");
const testNetwork = {
  mailConnection: {
    ca: cert,
    async resolveAddress(hostname: string) {
      expect(hostname).toBe("mail.example.com");
      return "127.0.0.1";
    },
  },
};
const mail = Buffer.concat([
  Buffer.from("From: sender@example.com\r\nSubject: test\r\n\r\n.dot-stuffed\r\n"),
  Buffer.from([0xe9, 13, 10]),
]);

async function listening(server: Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const bound = server.address();
  if (!bound || typeof bound === "string") throw new Error("Fixture did not bind a TCP port");
  return String(bound.port);
}

function readLines(socket: Socket, use: (line: string) => void) {
  let partial = Buffer.alloc(0);
  const onData = (chunk: Buffer) => {
    partial = Buffer.concat([partial, chunk]);
    while (true) {
      const end = partial.indexOf("\r\n");
      if (end < 0) return;
      const line = partial.subarray(0, end).toString();
      partial = partial.subarray(end + 2);
      use(line);
    }
  };
  socket.on("data", onData);
  socket.on("error", () => {});
  return () => socket.off("data", onData);
}

function popBox(socket: Socket, commands: string[]) {
  readLines(socket, (line) => {
    commands.push(line);
    if (line === "UIDL") socket.write("+OK mailbox listing\r\n1 old-uid\r\n2 new-uid\r\n.\r\n");
    else if (line === "RETR 2") {
      socket.write("+OK message follows\r\n");
      const encoded = Buffer.from(mail.toString("latin1").replace("\r\n.dot-stuffed", "\r\n..dot-stuffed"), "latin1");
      socket.write(encoded);
      socket.write(".\r\n");
    } else if (line === "QUIT") socket.end("+OK bye\r\n");
    else socket.write("+OK\r\n");
  });
}

test("POP3 uses STLS before credentials, preserves raw octets, and persists UIDL history", async () => {
  const commands: string[] = [];
  const context = createSecureContext({ key, cert });
  const server = tcpServer((socket) => {
    socket.write("+OK ready\r\n");
    const detach = readLines(socket, (line) => {
      commands.push(line);
      if (line !== "STLS") { socket.end("-ERR TLS required\r\n"); return; }
      detach();
      socket.write("+OK upgrade\r\n", () => {
        const secured = new TLSSocket(socket, { isServer: true, secureContext: context });
        popBox(secured, commands);
      });
    });
  });
  try {
    const port = await listening(server);
    const provider = createInboundProvider("pop3", {
      host: "mail.example.com", port, tls: "starttls", username: "fixture", password: "testing",
    }, testNetwork);
    const poll = await provider.poll!({ uidls: ["old-uid", "expunged-uid"] });
    expect(poll.cursor).toEqual({ uidls: ["old-uid", "new-uid"] });
    expect(poll.messages[0]).toMatchObject({ key: "pop3:new-uid", originalRaw: true });
    expect(Buffer.from(poll.messages[0]!.raw as Uint8Array)).toEqual(mail);
    expect(commands).toEqual(["STLS", "USER fixture", "PASS testing", "UIDL", "RETR 2", "QUIT"]);
    const next = await provider.poll!(poll.cursor);
    expect(next.messages).toEqual([]);
  } finally {
    server.close();
  }
});

test("POP3 refuses a STARTTLS downgrade before sending credentials", async () => {
  const commands: string[] = [];
  const server = tcpServer((socket) => {
    socket.write("+OK ready\r\n");
    readLines(socket, (line) => { commands.push(line); socket.end("-ERR unsupported\r\n"); });
  });
  try {
    const port = await listening(server);
    const provider = createInboundProvider("pop3", {
      host: "mail.example.com", port, tls: "starttls", username: "fixture", password: "testing",
    }, testNetwork);
    await expect(provider.testConnection()).rejects.toThrow("POP3 command was rejected");
    expect(commands).toEqual(["STLS"]);
  } finally {
    server.close();
  }
});

test("POP3 skips an oversized message and retrieves the next UID on a fresh session", async () => {
  const commands: string[] = [];
  const server = tlsServer({ key, cert }, (socket) => {
    socket.write("+OK ready\r\n");
    readLines(socket, (line) => {
      commands.push(line);
      if (line === "UIDL") socket.write("+OK mailbox listing\r\n1 oversized\r\n2 valid\r\n.\r\n");
      else if (line === "RETR 1") socket.write(`+OK message follows\r\n${"x".repeat(64 * 1024 + 1)}`);
      else if (line === "RETR 2") socket.write("+OK message follows\r\nSubject: Valid\r\n\r\nBody\r\n.\r\n");
      else if (line === "QUIT") socket.end("+OK bye\r\n");
      else socket.write("+OK\r\n");
    });
  });
  try {
    const port = await listening(server);
    const provider = createInboundProvider("pop3", {
      host: "mail.example.com", port, tls: "implicit", username: "fixture", password: "testing",
    }, testNetwork);
    const skipped = await provider.poll!({});
    expect(skipped).toEqual({ messages: [], cursor: { uidls: ["oversized"] }, skippedCount: 1 });
    const next = await provider.poll!(skipped.cursor);
    expect(next.cursor).toEqual({ uidls: ["oversized", "valid"] });
    expect(next.messages.map(({ key }) => key)).toEqual(["pop3:valid"]);
    expect(commands.filter((command) => command.startsWith("RETR"))).toEqual(["RETR 1", "RETR 2"]);
  } finally {
    server.close();
  }
});

test("SMTP sends a readable MIME stream, preserves envelope BCC and distinguishes partial rejection", async () => {
  const commands: string[] = [];
  const content: string[] = [];
  const server = tlsServer({ key, cert }, (socket) => {
    let data = false;
    socket.write("220 smtp.fixture ESMTP\r\n");
    readLines(socket, (line) => {
      if (data) {
        if (line === ".") { data = false; socket.write("250 2.0.0 accepted\r\n"); }
        else content.push(line);
        return;
      }
      commands.push(line);
      if (/^EHLO/i.test(line)) socket.write("250-smtp.fixture\r\n250 SIZE 1000000\r\n");
      else if (/^DATA$/i.test(line)) { data = true; socket.write("354 start mail\r\n"); }
      else if (/^RCPT TO:<reject@example.com>/i.test(line)) socket.write("550 5.1.1 unknown mailbox\r\n");
      else if (/^RCPT TO:<defer@example.com>/i.test(line)) socket.write("451 4.3.0 try later\r\n");
      else if (/^QUIT$/i.test(line)) socket.end("221 bye\r\n");
      else socket.write("250 OK\r\n");
    });
  });
  try {
    const port = await listening(server);
    const provider = createOutboundProvider("smtp", { host: "mail.example.com", port, tls: "implicit" }, testNetwork);
    const result = await provider.send({
      from: "sender@example.com", to: ["box@example.com"], cc: ["reject@example.com", "defer@example.com"], bcc: ["hidden@example.com"],
      raw: Readable.from([
        "Message-ID: <local@example.com>\r\nFrom: sender@example.com\r\nTo: box@example.com\r\n",
        "Subject: SMTP\r\n\r\nBody\r\n",
      ]),
      idempotencyKey: "smtp-test", subject: "SMTP", text: "Body",
    });
    expect(result.accepted).toEqual(["box@example.com", "hidden@example.com"]);
    expect(result.rejected).toEqual(["reject@example.com", "defer@example.com"]);
    expect(result.recipientRejections).toEqual([
      { recipient: "reject@example.com", responseCode: 550 },
      { recipient: "defer@example.com", responseCode: 451 },
    ]);
    expect(commands).toContain("RCPT TO:<hidden@example.com>");
    expect(content.join("\n")).toContain("Subject: SMTP\n\nBody");
    expect(content.some((line) => /^bcc:/i.test(line))).toBe(false);
    expect(provider.capabilities.supportsDeliveryEvents).toBe(false);
    const allRejected = await provider.send({
      from: "sender@example.com", to: ["reject@example.com", "defer@example.com"],
      raw: Readable.from(["Subject: SMTP\r\n\r\nBody\r\n"]), idempotencyKey: "smtp-all-rejected", subject: "SMTP",
    });
    expect(allRejected.accepted).toEqual([]);
    expect(allRejected.recipientRejections).toEqual(result.recipientRejections);
  } finally {
    server.close();
  }
});

test("SMTP separates a lost DATA acknowledgment from a safe retry and a definitive refusal", async () => {
  const server = tlsServer({ key, cert }, (socket) => {
    let recipient = "";
    let data = false;
    socket.write("220 smtp.fixture ESMTP\r\n");
    readLines(socket, (line) => {
      if (data) {
        if (line !== ".") return;
        data = false;
        if (recipient === "temporary") socket.write("451 Try again\r\n");
        else if (recipient === "permanent") socket.write("554 Rejected\r\n");
        else if (recipient === "partial-reply") socket.end("451 Truncated");
        else socket.end();
      } else if (line.startsWith("RCPT TO:")) {
        recipient = /^RCPT TO:<([^@]+)/.exec(line)?.[1] ?? "";
        if (recipient === "pre-data") socket.end();
        else socket.write("250 OK\r\n");
      } else if (line === "DATA") {
        data = true;
        socket.write("354 Start input\r\n");
      } else {
        socket.write("250 OK\r\n");
      }
    });
  });
  try {
    const port = await listening(server);
    const provider = createOutboundProvider("smtp", { host: "mail.example.com", port, tls: "implicit" }, testNetwork);
    const send = (recipient: string) => provider.send({
      from: "sender@example.com", to: [`${recipient}@example.com`],
      raw: Readable.from(["Subject: SMTP\r\n\r\nBody\r\n"]), idempotencyKey: recipient, subject: "SMTP",
    });
    await expect(send("post-data")).rejects.toMatchObject({ outcome: "unknown", responseCode: "ECONNECTION" });
    await expect(send("partial-reply")).rejects.toMatchObject({ outcome: "unknown", responseCode: "451" });
    await expect(send("pre-data")).rejects.toMatchObject({ outcome: "temporary", responseCode: "ECONNECTION" });
    await expect(send("temporary")).rejects.toMatchObject({ outcome: "temporary", responseCode: "451" });
    await expect(send("permanent")).rejects.toMatchObject({ outcome: "permanent", responseCode: "554" });
  } finally {
    server.close();
  }
});

test("SMTP STARTTLS refuses unencrypted submission when negotiation is unavailable", async () => {
  const commands: string[] = [];
  const server = tcpServer((socket) => {
    socket.write("220 smtp.fixture ESMTP\r\n");
    readLines(socket, (line) => {
      commands.push(line);
      if (/^EHLO/i.test(line)) socket.write("250 smtp.fixture\r\n");
      else if (line === "STARTTLS") socket.end("454 TLS disabled\r\n");
      else socket.end("530 TLS required\r\n");
    });
  });
  try {
    const port = await listening(server);
    const provider = createOutboundProvider("smtp", {
      host: "mail.example.com", port, tls: "starttls", username: "fixture", password: "testing",
    }, testNetwork);
    await expect(provider.testConnection()).rejects.toThrow("SMTP connection verification failed");
    expect(commands.some((line) => /^(AUTH|MAIL FROM)/i.test(line))).toBe(false);
  } finally {
    server.close();
  }
});

test("IMAP skips oversized messages, polls bounded raw source by UID, resets the cursor and listens with IDLE", async () => {
  const commands: string[] = [];
  let uidValidity = 8;
  const server = tlsServer({ key, cert }, (socket) => {
    let authTag = "";
    socket.write("* OK IMAP ready\r\n");
    readLines(socket, (line) => {
      if (authTag) { socket.write(`${authTag} OK authenticated\r\n`); authTag = ""; return; }
      commands.push(line);
      const sep = line.indexOf(" ");
      const tag = line.slice(0, sep);
      const command = line.slice(sep + 1);
      if (command === "CAPABILITY") socket.write(`* CAPABILITY IMAP4rev1 AUTH=PLAIN IDLE\r\n${tag} OK capability\r\n`);
      else if (command.startsWith("AUTHENTICATE")) { authTag = tag; socket.write("+ \r\n"); }
      else if (command.startsWith("LOGIN")) socket.write(`${tag} OK authenticated\r\n`);
      else if (command.startsWith("LIST")) socket.write(`* LIST (\\HasNoChildren) "/" "INBOX"\r\n${tag} OK list\r\n`);
      else if (/^(EXAMINE|SELECT)/.test(command)) socket.write(`* 1 EXISTS\r\n* OK [UIDVALIDITY ${uidValidity}]\r\n* OK [UIDNEXT 5]\r\n${tag} OK [READ-ONLY] selected\r\n`);
      else if (command.startsWith("UID SEARCH")) socket.write(`* SEARCH 3 4\r\n${tag} OK search\r\n`);
      else if (command.startsWith("UID FETCH 3")) socket.write(`* 1 FETCH (UID 3 RFC822.SIZE 50000000)\r\n${tag} OK fetch\r\n`);
      else if (command.startsWith("UID FETCH")) {
        socket.write(`* 1 FETCH (UID 4 RFC822.SIZE ${mail.length} BODY[]<0> {${mail.length}}\r\n`);
        socket.write(mail);
        socket.write(`)\r\n${tag} OK fetch\r\n`);
      } else if (command === "IDLE") socket.write("+ idling\r\n* 2 EXISTS\r\n");
      else socket.write(`${tag} OK\r\n`);
    });
  });
  try {
    const port = await listening(server);
    const provider = createInboundProvider("imap", {
      host: "mail.example.com", port, tls: "implicit", username: "fixture", password: "testing",
    }, testNetwork);
    const first = await provider.poll!({});
    expect(first.cursor).toEqual({ uidValidity: "8", lastUid: 4 });
    expect(first.skippedCount).toBe(1);
    expect(commands.filter((command) => command.includes("UID FETCH 3"))).toHaveLength(1);
    expect(commands.filter((command) => command.includes("UID FETCH 3"))[0]).not.toContain("BODY");
    expect(Buffer.from(first.messages[0]!.raw as Uint8Array)).toEqual(mail);
    expect((await provider.poll!(first.cursor)).messages).toHaveLength(0);
    uidValidity = 9;
    const reset = await provider.poll!(first.cursor);
    expect(reset.messages[0]!.key).toBe("imap:INBOX:9:4");
    expect(reset.cursor).toEqual({ uidValidity: "9", lastUid: 4 });
    await provider.waitForChanges!(AbortSignal.timeout(1500));
    expect(commands.some((command) => command.endsWith(" IDLE"))).toBe(true);
  } finally {
    server.close();
  }
});

test("normal mail providers reject loopback instead of dialing it", async () => {
  const server = tcpServer((socket) => socket.destroy());
  try {
    const port = await listening(server);
    for (const driver of ["imap", "pop3"] as const) {
      const provider = createInboundProvider(driver, {
        host: "127.0.0.1", port, tls: "implicit", username: "fixture", password: "testing",
      });
      await expect(provider.testConnection()).rejects.toHaveProperty("code", "ssrf_blocked");
    }
    const smtp = createOutboundProvider("smtp", { host: "127.0.0.1", port, tls: "implicit" });
    await expect(smtp.testConnection()).rejects.toHaveProperty("code", "ssrf_blocked");
  } finally {
    server.close();
  }
});
