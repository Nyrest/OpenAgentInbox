import { once } from "node:events";
import { connect, isIP, type Socket } from "node:net";
import { checkServerIdentity, connect as connectTls } from "node:tls";
import { ValidationError } from "@openagentinbox/shared";
import { mailTarget, maxMessageBytes, ProviderError, required, strings, timeoutMs, type ProviderOptions } from "./common";
import type { InboundMessage, InboundProvider, ProviderFields } from "./contracts";
import { pollingCapabilities } from "./mailbox";

const lineEnd = Buffer.from("\r\n");
const uidlLimit = 8 * 1024 * 1024;
const multilineLineLimit = 64 * 1024;

class Pop3LimitError extends ValidationError {}

class Pop3Session {
  private pending = Buffer.alloc(0);

  constructor(private socket: Socket) {}

  async command(command?: string): Promise<void> {
    if (command !== undefined) this.socket.write(`${command}\r\n`);
    const reply = (await this.line(512)).toString("ascii");
    if (!/^\+OK(?: |$)/.test(reply)) throw new ProviderError("POP3 command was rejected", "permanent");
  }

  async multiline(limit: number): Promise<Buffer[]> {
    let total = 0;
    const lines: Buffer[] = [];
    while (true) {
      const line = await this.line(Math.min(limit, multilineLineLimit));
      if (line.length === 1 && line[0] === 46) return lines;
      const content = line[0] === 46 ? line.subarray(1) : line;
      total += content.length + lineEnd.length;
      if (total > limit) throw new Pop3LimitError("POP3 response exceeds the byte limit");
      lines.push(content, lineEnd);
    }
  }

  async upgrade(hostname: string, ca?: string, signal?: AbortSignal): Promise<void> {
    await this.command("STLS");
    if (this.pending.length || this.socket.readableLength) throw new ValidationError("Unexpected bytes before POP3 TLS upgrade");
    const secured = connectTls({
      socket: this.socket,
      servername: isIP(hostname) ? undefined : hostname,
      rejectUnauthorized: true,
      ca,
      checkServerIdentity: (_name, certificate) => checkServerIdentity(hostname, certificate),
    });
    this.socket = secured;
    this.prepareSocket();
    await once(secured, "secureConnect", { signal });
  }

  prepareSocket(): void {
    this.socket.on("error", () => {});
    this.socket.setTimeout(timeoutMs, () => this.socket.destroy(new Error("POP3 connection timed out")));
  }

  close(): void {
    this.socket.destroy();
  }

  async quit(): Promise<void> {
    if (!this.socket.destroyed) await this.command("QUIT").catch(() => {});
  }

  private async line(limit: number): Promise<Buffer> {
    while (true) {
      const end = this.pending.indexOf(lineEnd);
      if (end >= 0) {
        if (end > limit) throw new Pop3LimitError("POP3 line exceeds the byte limit");
        const line = this.pending.subarray(0, end);
        this.pending = this.pending.subarray(end + lineEnd.length);
        return line;
      }
      if (this.pending.length > limit && (this.pending.length !== limit + 1 || this.pending[limit] !== 13)) {
        throw new Pop3LimitError("POP3 line exceeds the byte limit");
      }
      const chunk: Buffer | null = this.socket.read();
      if (chunk) {
        this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : Buffer.from(chunk);
      } else {
        await this.waitForData();
      }
    }
  }

  private async waitForData(): Promise<void> {
    const socket = this.socket;
    if (socket.destroyed || socket.readableEnded) throw new ProviderError("POP3 connection closed", "temporary");
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        socket.off("readable", readable);
        socket.off("end", closed);
        socket.off("close", closed);
        socket.off("error", closed);
      };
      const readable = () => { cleanup(); resolve(); };
      const closed = () => { cleanup(); reject(new ProviderError("POP3 connection closed", "temporary")); };
      socket.once("readable", readable);
      socket.once("end", closed);
      socket.once("close", closed);
      socket.once("error", closed);
    });
  }
}

export function createPop3Provider(fields: ProviderFields, options: ProviderOptions = {}): InboundProvider {
  const username = required(fields, "username");
  const password = required(fields, "password");
  if (/[\r\n\0]/.test(username) || /[\r\n\0]/.test(password)) throw new ValidationError("Invalid POP3 credentials");

  async function withSession<T>(action: (session: Pop3Session) => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const { host, hostname, port, secure, ca } = await mailTarget(fields, options);
    signal?.throwIfAborted();
    const socket = secure
      ? connectTls({
        host, port, servername: isIP(hostname) ? undefined : hostname, rejectUnauthorized: true,
        ca,
        checkServerIdentity: (_name, certificate) => checkServerIdentity(hostname, certificate),
      })
      : connect({ host, port });
    const session = new Pop3Session(socket);
    session.prepareSocket();
    const close = () => session.close();
    signal?.addEventListener("abort", close, { once: true });
    try {
      await session.command();
      if (!secure) await session.upgrade(hostname, ca, signal);
      await session.command(`USER ${username}`);
      await session.command(`PASS ${password}`);
      const result = await action(session);
      await session.quit();
      return result;
    } finally {
      signal?.removeEventListener("abort", close);
      session.close();
    }
  }

  async function listUids(session: Pop3Session) {
    await session.command("UIDL");
    const list = await session.multiline(uidlLimit);
    return list.filter((_, index) => index % 2 === 0).map((line) => {
      const match = /^([1-9]\d*) ([\x21-\x7e]{1,70})$/.exec(line.toString("latin1"));
      const number = Number(match?.[1]);
      const uidl = match?.[2];
      if (!uidl || !Number.isSafeInteger(number)) throw new ValidationError("Invalid POP3 UIDL response");
      return { number, uidl };
    });
  }

  return {
    driver: "pop3",
    capabilities: { ...pollingCapabilities, supportsUidl: true },
    async testConnection() {
      await withSession(async (session) => { await listUids(session); });
    },
    async poll(cursor, signal) {
      return withSession(async (session) => {
        const current = await listUids(session);
        const available = new Set(current.map(({ uidl }) => uidl));
        const seen = new Set(strings(cursor.uidls).filter((uidl) => available.has(uidl)));
        const messages: InboundMessage[] = [];
        let remaining = maxMessageBytes;
        let skippedCount = 0;
        for (const { number, uidl } of current.filter(({ uidl }) => !seen.has(uidl)).slice(0, 20)) {
          signal?.throwIfAborted();
          await session.command(`RETR ${number}`);
          let raw: Buffer;
          try {
            raw = Buffer.concat(await session.multiline(maxMessageBytes));
          } catch (error) {
            if (!(error instanceof Pop3LimitError)) throw error;
            // The oversized response may still be arriving. Resume on a fresh session.
            session.close();
            seen.add(uidl);
            skippedCount++;
            break;
          }
          if (raw.length > remaining) break;
          remaining -= raw.length;
          messages.push({ key: `pop3:${uidl}`, raw, originalRaw: true });
          seen.add(uidl);
        }
        return { messages, cursor: { uidls: [...seen] }, skippedCount };
      }, signal);
    },
  };
}
