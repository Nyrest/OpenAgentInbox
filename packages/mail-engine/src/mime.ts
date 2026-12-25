import { createHash } from "node:crypto";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { MailParser, type AddressObject, type AttachmentStream, type MessageText } from "mailparser";
import MailComposer from "nodemailer/lib/mail-composer/index.js";

export const MAX_RAW_MESSAGE_BYTES = 64 * 1024 * 1024;
export const MAX_OUTBOUND_RECIPIENTS = 50;
export type MimeSource = Uint8Array | Readable | ReadableStream<Uint8Array>;
export type MailAddress = { address: string; name?: string };
export type MimeAttachment = {
  filename: string | null;
  contentType: string;
  contentId: string | null;
  disposition: string | null;
  content: Readable;
};
export type ParsedMessage = {
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  headers: { name: string; value: string }[];
  from: MailAddress[];
  to: MailAddress[];
  cc: MailAddress[];
  bcc: MailAddress[];
  replyTo: MailAddress[];
  subject: string;
  date: Date | null;
  text: string | null;
  html: string | null;
};

export function nodeReadable(source: MimeSource): Readable {
  if (source instanceof Readable) return source;
  if (source instanceof Uint8Array) return Readable.from([source]);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let ended = false;
  return new Readable({
    read() {
      reader ??= source.getReader();
      void reader.read().then((chunk) => {
        if (this.destroyed) return;
        if (chunk.done) {
          ended = true;
          reader?.releaseLock();
        }
        this.push(chunk.done ? null : chunk.value);
      }, (error) => this.destroy(error));
    },
    destroy(error, done) {
      if (!ended) {
        const cancellation = reader ? reader.cancel(error) : source.cancel(error);
        reader?.releaseLock();
        void cancellation.catch(() => undefined);
      }
      done(error);
    },
  });
}

export class MimeSizeLimitError extends RangeError {}

/** Retain only the header block. Hash the original body bytes, including MIME parts. */
export async function mimeContentIdentity(source: MimeSource) {
  const chunks: Buffer[] = [];
  const hash = createHash("sha256");
  let inBody = false;
  let afterLF = false;
  for await (const chunk of nodeReadable(source)) {
    if (inBody) {
      hash.update(chunk);
      continue;
    }
    // The empty line can straddle storage chunks, with CRLF or LF line endings.
    let end = 0;
    while (end < chunk.length) {
      const byte = chunk[end++];
      if (byte === 10 && afterLF) {
        inBody = true;
        break;
      }
      if (byte !== 13) afterLF = byte === 10;
    }
    chunks.push(chunk.subarray(0, end));
    if (inBody) hash.update(chunk.subarray(end));
  }
  if (!inBody) {
    // Without a header boundary only byte-identical replays are recognizable.
    for (const chunk of chunks) hash.update(chunk);
    return { messageId: null, fingerprint: `raw:${hash.digest("hex")}` };
  }
  const { messageId, headers } = await parseMime(chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks));
  const stable = ["from", "subject", "date", "content-type", "content-transfer-encoding"].map(name =>
    headers.filter(header => header.name.toLowerCase() === name).map(header => header.value));
  return { messageId, fingerprint: hash.update("\0").update(JSON.stringify([messageId, ...stable])).digest("hex") };
}

export function envelopeFingerprint(recipient: string, sender: string | undefined, fingerprint: string) {
  return createHash("sha256").update(JSON.stringify([recipient.trim().toLowerCase(), sender ?? "", fingerprint])).digest("hex");
}

export function limitMimeSource(source: MimeSource, maxBytes = MAX_RAW_MESSAGE_BYTES): Readable {
  let bytes = 0;
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.byteLength;
      if (bytes > maxBytes) done(new MimeSizeLimitError("MIME message exceeds the configured size limit"));
      else done(null, chunk);
    },
  });
  void pipeline(nodeReadable(source), limiter).catch(() => undefined);
  return limiter;
}

function addresses(value: unknown): MailAddress[] {
  const groups = Array.isArray(value) ? value as AddressObject[] : value ? [value as AddressObject] : [];
  return groups.flatMap((group) => group.value.flatMap(function flatten(address): MailAddress[] {
    if (address.group) return address.group.flatMap(flatten);
    return address.address ? [{ address: address.address, ...(address.name && { name: address.name }) }] : [];
  }));
}

export function normalizeMessageId(value: string): string | null {
  const id = value.trim().replace(/^<|>$/g, "");
  return id && !/[\s<>\x00-\x1f\x7f]/.test(id) ? `<${id}>` : null;
}

function messageIds(value: unknown): string[] {
  if (Array.isArray(value)) return [...new Set(value.flatMap(messageIds))];
  if (typeof value !== "string") return [];
  const values = value.match(/<[^<>]+>/g) ?? value.trim().split(/\s+/);
  return values.flatMap((id) => normalizeMessageId(id) ?? []);
}

export async function parseMime(
  source: MimeSource,
  onAttachment?: (part: MimeAttachment) => Promise<void>,
): Promise<ParsedMessage> {
  const parser = new MailParser({ skipImageLinks: true, skipTextToHtml: true, skipHtmlToText: true });
  const rawHeaders: ParsedMessage["headers"] = [];
  let headers = new Map<string, unknown>();
  let text: string | null = null;
  let html: string | null = null;
  parser.on("headers", (value: Map<string, unknown>) => { headers = value; });
  parser.on("headerLines", (lines: { key: string; line: string }[]) => {
    for (const { key, line } of lines) {
      const colon = line.indexOf(":");
      rawHeaders.push({ name: colon < 0 ? key : line.slice(0, colon), value: line.slice(colon + 1).trim() });
    }
  });

  const pumping = pipeline(limitMimeSource(source), parser);
  void pumping.catch(() => undefined);
  try {
    for await (const part of parser as AsyncIterable<AttachmentStream | MessageText>) {
      if (part.type === "text") {
        text = part.text ?? null;
        html = part.html || null;
        continue;
      }
      try {
        const attachment = {
          filename: part.filename ?? null,
          contentType: part.contentType,
          contentId: part.contentId?.replace(/^<|>$/g, "") ?? null,
          disposition: part.contentDisposition ?? null,
          content: part.content,
        };
        if (onAttachment) await onAttachment(attachment);
        else for await (const _ of part.content) { /* Drain the part before MailParser continues. */ }
      } finally {
        part.release?.();
      }
    }
    await pumping;
  } finally {
    parser.destroy();
    await pumping.catch(() => undefined);
  }

  const date = headers.get("date");
  const subject = headers.get("subject");
  return {
    messageId: messageIds(headers.get("message-id"))[0] ?? null,
    inReplyTo: messageIds(headers.get("in-reply-to"))[0] ?? null,
    references: messageIds(headers.get("references")),
    headers: rawHeaders,
    from: addresses(headers.get("from")),
    to: addresses(headers.get("to")),
    cc: addresses(headers.get("cc")),
    bcc: addresses(headers.get("bcc")),
    replyTo: addresses(headers.get("reply-to")),
    subject: typeof subject === "string" ? subject : "",
    date: date instanceof Date && Number.isFinite(date.getTime()) ? date : null,
    text, html,
  };
}

export type ComposeMessage = {
  from: MailAddress;
  to?: MailAddress[];
  cc?: MailAddress[];
  bcc?: MailAddress[];
  keepBcc?: boolean;
  replyTo?: MailAddress[];
  subject: string;
  text?: string | null;
  html?: string | null;
  date?: Date;
  messageId?: string;
  inReplyTo?: string | null;
  references?: string[];
  headers?: Record<string, string>;
  attachments?: { filename: string; content: Uint8Array | Readable; contentType: string; cid?: string }[];
};

const controlledHeaders = /^(?:from|sender|to|cc|bcc|subject|date|message-id|in-reply-to|references|reply-to|mime-version|return-path|content-.*|resent-.*)$/i;

export function composeMime(message: ComposeMessage): Readable {
  const headers = Object.fromEntries(Object.entries(message.headers ?? {}).map(([name, value]) => {
    if (!/^[a-z0-9][a-z0-9-]{0,77}$/i.test(name) || /[\x00-\x1f\x7f]/.test(value) || controlledHeaders.test(name)) {
      throw new TypeError("Invalid custom mail header");
    }
    return [name, value];
  }));
  const mime = new MailComposer({
    from: message.from, to: message.to, cc: message.cc, bcc: message.bcc, replyTo: message.replyTo,
    subject: message.subject, text: message.text ?? undefined, html: message.html ?? undefined, date: message.date,
    messageId: message.messageId, inReplyTo: message.inReplyTo ?? undefined, references: message.references,
    headers, disableFileAccess: true, disableUrlAccess: true,
    attachments: message.attachments?.map((attachment) => ({
      ...attachment,
      content: attachment.content instanceof Readable ? attachment.content : Buffer.from(attachment.content),
      contentDisposition: attachment.cid ? "inline" : "attachment",
    })),
  }).compile();
  mime.keepBcc = message.keepBcc === true;
  return mime.createReadStream();
}

export async function composeMimeBytes(message: ComposeMessage): Promise<Buffer> {
  const stream = limitMimeSource(composeMime(message));
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

export function normalizeSubject(subject: string): string {
  return subject.normalize("NFKC").trim()
    .replace(/^(?:(?:re|fwd?|aw|sv)(?:\[\d+\])?\s*:\s*)+/iu, "")
    .replace(/\s+/gu, " ").trim().toLowerCase();
}
