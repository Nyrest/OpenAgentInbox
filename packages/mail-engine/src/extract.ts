import mammoth from "mammoth";
import { extractText, getDocumentProxy } from "unpdf";
import { fromBuffer } from "yauzl";
import { limitMimeSource, type MimeSource } from "./mime";

const MAX_INPUT = 12 * 1024 * 1024;
const MAX_ZIP_EXPANDED = 32 * 1024 * 1024;
const MAX_TEXT = 300_000;
const PDF = "application/pdf";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const TEXT = new Set(["text/plain", "text/markdown", "text/x-markdown", "text/csv"]);

type Extraction =
  | { status: "completed"; text: string }
  | { status: "unsupported" | "failed"; text: null };

function verifyDocxArchive(buffer: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    fromBuffer(buffer, { lazyEntries: true, validateEntrySizes: true }, (error, zip) => {
      if (error || !zip) { reject(error ?? new Error("Invalid document archive")); return; }
      let total = 0;
      const fail = (cause: unknown) => { zip.close(); reject(cause); };
      zip.once("error", fail);
      zip.once("end", resolve);
      if (zip.entryCount > 512) { fail(new Error("Too many document archive entries")); return; }
      zip.on("entry", (entry) => {
        total += entry.uncompressedSize;
        if (total > MAX_ZIP_EXPANDED || entry.isEncrypted()) {
          fail(new Error("Document archive exceeds limits"));
          return;
        }
        if (entry.fileName.endsWith("/")) { zip.readEntry(); return; }
        zip.openReadStream(entry, (entryError, stream) => {
          if (entryError || !stream) { fail(entryError ?? new Error("Invalid document entry")); return; }
          stream.once("error", fail);
          stream.once("end", () => zip.readEntry());
          stream.resume();
        });
      });
      zip.readEntry();
    });
  });
}

function extractKind({ mimeType, filename }: { mimeType: string; filename?: string | null }) {
  const media = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (media === PDF || media === DOCX || TEXT.has(media)) return media;
  if (media === "application/octet-stream" && filename) {
    if (/\.pdf$/i.test(filename)) return PDF;
    if (/\.docx$/i.test(filename)) return DOCX;
    if (/\.(txt|md|markdown|csv)$/i.test(filename)) return "text/plain";
  }
}

export async function extractAttachmentText(
  source: MimeSource, metadata: { mimeType: string; filename?: string | null; size?: number },
): Promise<Extraction> {
  const kind = extractKind(metadata);
  if (!kind || (metadata.size ?? 0) > MAX_INPUT) {
    if (source instanceof ReadableStream) await source.cancel().catch(() => undefined);
    else if (!(source instanceof Uint8Array)) source.destroy();
    return { status: "unsupported", text: null };
  }
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of limitMimeSource(source, MAX_INPUT)) chunks.push(Buffer.from(chunk));
    const buffer = Buffer.concat(chunks);
    let text: string;
    if (kind === PDF) {
      const pdf = await getDocumentProxy(Uint8Array.from(buffer), {
        useSystemFonts: false, disableFontFace: true, enableXfa: false, useWorkerFetch: false, verbosity: 0,
      });
      try {
        if (pdf.numPages > 200) return { status: "unsupported", text: null };
        ({ text } = await extractText(pdf, { mergePages: true }));
      } finally {
        await pdf.loadingTask.destroy();
      }
    } else if (kind === DOCX) {
      await verifyDocxArchive(buffer);
      ({ value: text } = await mammoth.extractRawText({ buffer }));
    } else {
      text = new TextDecoder().decode(buffer);
    }
    return { status: "completed", text: text.replaceAll("\0", "").trim().slice(0, MAX_TEXT) };
  } catch {
    return { status: "failed", text: null };
  }
}
