import { createHash, randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { nodeReadable } from "@openagentinbox/mail-engine";
import { NotFoundError } from "@openagentinbox/shared";
import { checkSize, ProviderError, sendJson, type ProviderOptions } from "./common";
import type { OutboundMessage, SizedSource } from "./contracts";

type Field = { source: SizedSource; token: string; escaped: boolean; length: number; digest?: string };

export async function rawSource(raw: OutboundMessage["raw"]): Promise<SizedSource> {
  return { size: await raw.size, open: () => raw.open() };
}

function storageError() {
  return new ProviderError("Could not read stored message", "temporary", "storage_unavailable");
}

/** One submission, including any sizing/signing pass. Only the current field is open. */
export class SendBody {
  private readonly controller = new AbortController();
  private readonly upload = new AbortController();
  // String bodies and opaque transports have no observable point of handover.
  private released = true;
  private terminated = true;
  readonly signal = this.controller.signal;
  readonly idleMs: number;
  private readonly idle: NodeJS.Timeout;
  private readonly ceiling: NodeJS.Timeout;
  private active?: Readable;
  private readonly fields: Field[] = [];
  private total = 0;
  failure?: Error;

  get unconfirmed(): "unknown" | "temporary" {
    return this.released ? "unknown" : "temporary";
  }

  requireComplete(idempotent = false) {
    if (!this.released || !this.terminated) {
      throw new ProviderError("Provider reported success before upload finished", idempotent ? "temporary" : "unknown",
        "premature_success", "Provider reported success before upload finished", idempotent);
    }
  }

  get encodedSize() {
    return this.fields.reduce((sum, field) => sum + field.length, 0);
  }

  constructor(options: ProviderOptions, private readonly job?: AbortSignal) {
    this.idleMs = options.sendIdleMs ?? 60_000;
    const timeout = () => {
      if (this.active) this.failure ??= new ProviderError("Upload timed out", "temporary", "upload_timeout");
      this.controller.abort(this.failure ?? new DOMException("Send timed out", "TimeoutError"));
    };
    this.idle = setTimeout(timeout, this.idleMs);
    this.ceiling = setTimeout(timeout, 15 * 60_000);
    this.signal.addEventListener("abort", () => this.stopUpload(), { once: true });
  }

  // A transport can stop consuming the request while still delivering its response.
  stopUpload() {
    this.upload.abort(this.signal.reason);
    this.active?.destroy();
  }

  [Symbol.dispose]() {
    clearTimeout(this.idle);
    clearTimeout(this.ceiling);
    this.controller.abort();
  }

  private async *bytes(source: SizedSource, verify?: Field): AsyncGenerator<Buffer> {
    // At this point the JSON suffix (or SMTP end-of-DATA) is still withheld.
    const cancel = () => {
      this.failure ??= new ProviderError("Upload cancelled", "temporary", "upload_cancelled");
      this.controller.abort(this.failure);
    };
    const { signal } = this.upload;
    this.job?.addEventListener("abort", cancel, { once: true, signal });
    try {
      if (this.job?.aborted) cancel();
      signal.throwIfAborted();
      const input = this.active = nodeReadable(source.open());
      const hash = verify && createHash("sha256");
      let remaining = source.size;
      for await (const chunk of input) {
        signal.throwIfAborted();
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        remaining -= data.length;
        if (remaining < 0) throw storageError();
        hash?.update(data);
        for (let i = 0; i < data.length; i += 48 * 1024) {
          signal.throwIfAborted();
          this.idle.refresh();
          yield data.subarray(i, i + 48 * 1024);
        }
      }
      signal.throwIfAborted();
      if (remaining !== 0) throw storageError();
      if (verify && hash) {
        const digest = hash.digest("hex");
        if (verify.digest && verify.digest !== digest) throw storageError();
        verify.digest = digest;
      }
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      this.failure = error instanceof NotFoundError ? error : storageError();
      throw this.failure;
    } finally {
      this.job?.removeEventListener("abort", cancel);
      this.active?.destroy();
      this.active = undefined;
    }
  }

  smtp(source: SizedSource) {
    this.released = this.terminated = false;
    const raw = Readable.from(this.bytes(source), { objectMode: false });
    let ended = false;
    let requested = false;
    let authorized = false;
    // The terminating dot needs both source EOF and the server's reply to DATA. Nodemailer may buffer all MIME before that reply.
    const update = () => { this.released = ended && authorized; };
    raw.once("end", () => { ended = true; update(); });
    const logger = {
      debug(entry: { tnx?: string }, line?: string) {
        if (entry?.tnx === "client" && line === "DATA") requested = true;
        // Pipelined replies to earlier commands also count, which can only suppress a retry.
        if (requested && entry?.tnx === "server" && /^[23]/.test(line ?? "")) authorized = true;
        update();
      },
      // Logged after the terminating dot has been written to the socket.
      info: (entry: { tnx?: string }) => { if (entry?.tnx === "message") this.terminated = true; },
    };
    return { raw, logger };
  }

  binary(source: SizedSource, limit: number) {
    checkSize(source.size, limit - this.total);
    this.total += source.size;
    const bytes = randomBytes(24);
    this.fields.push({ source, token: bytes.toString("base64"), escaped: false, length: 4 * Math.ceil(source.size / 3) });
    return bytes;
  }

  base64(source: SizedSource, limit: number) {
    return this.binary(source, limit).toString("base64");
  }

  async mime(source: SizedSource, limit: number) {
    checkSize(source.size, limit);
    const field = { source, token: crypto.randomUUID(), escaped: true, length: 0 };
    for await (const chunk of this.encode(field, true)) field.length += chunk.length;
    this.fields.push(field);
    return field.token;
  }

  private async *encode(field: Field, firstPass: boolean) {
    const chunks = this.bytes(field.source, firstPass || field.digest ? field : undefined);
    if (field.escaped) {
      // Match Buffer.toString("utf8"), including a leading BOM and incomplete final sequences.
      const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
      for await (const chunk of chunks) {
        const text = decoder.decode(chunk, { stream: true });
        if (text) yield Buffer.from(JSON.stringify(text).slice(1, -1));
      }
      const tail = decoder.decode();
      if (tail) yield Buffer.from(JSON.stringify(tail).slice(1, -1));
      return;
    }
    let carry: Buffer = Buffer.alloc(0);
    for await (const chunk of chunks) {
      const data = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      const end = data.length - data.length % 3;
      if (end) yield Buffer.from(data.toString("base64", 0, end), "ascii");
      carry = data.subarray(end);
    }
    if (carry.length) yield Buffer.from(carry.toString("base64"), "ascii");
  }

  private plan(json: string, limit: number) {
    const parts: (Buffer | Field)[] = [];
    let offset = 0;
    let size = Buffer.byteLength(json);
    for (const field of this.fields) {
      const marker = '"' + field.token + '"';
      const start = json.indexOf(marker, offset) + 1;
      if (!start || json.indexOf(marker) !== json.lastIndexOf(marker)) throw new Error("Invalid send placeholder");
      parts.push(Buffer.from(json.slice(offset, start)), field);
      offset = start + field.token.length;
      size += field.length - field.token.length;
    }
    parts.push(Buffer.from(json.slice(offset)));
    checkSize(size, limit);
    return { size, parts };
  }

  private async *chunks(parts: (Buffer | Field)[], firstPass = false) {
    for (const part of parts) {
      this.upload.signal.throwIfAborted();
      if (Buffer.isBuffer(part)) {
        this.idle.refresh();
        if (!firstPass && part === parts.at(-1)) this.released = true;
        yield part;
        continue;
      }
      // A second MIME read can have the same byte count but a different escaped length.
      let remaining = part.length;
      for await (const data of this.encode(part, firstPass)) {
        remaining -= data.length;
        if (remaining < 0) this.mismatch();
        yield data;
      }
      if (remaining) this.mismatch();
    }
  }

  private mismatch(): never {
    this.failure = storageError();
    throw this.failure;
  }

  json(payload: object, limit: number) {
    if (!this.fields.length) return { body: sendJson(payload, limit), signal: this.signal };
    this.released = false;
    const { size, parts } = this.plan(JSON.stringify(payload), limit);
    const chunks = this.chunks(parts);
    const body = new ReadableStream<Uint8Array>({
      pull: async controller => {
        try {
          const next = await chunks.next();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        } catch (error) {
          if (!this.upload.signal.aborted) throw error;
        }
      },
      cancel: () => { this.stopUpload(); void chunks.return(undefined).catch(() => {}); },
    }, { highWaterMark: 0 });
    return { body, headers: { "content-length": String(size) }, signal: this.signal };
  }

  async signed(json: string, limit: number) {
    this.released = false;
    const { size, parts } = this.plan(json, limit);
    const hash = createHash("sha256");
    for await (const chunk of this.chunks(parts, true)) hash.update(chunk);
    const body = Readable.from(this.chunks(parts), { objectMode: false });
    // Smithy's Node handler pipes the stream but does not propagate source errors to its socket.
    body.on("error", error => { if (!this.upload.signal.aborted) this.controller.abort(error); });
    return { body, headers: { "content-length": String(size), "x-amz-content-sha256": hash.digest("hex") } };
  }
}
