import { Readable } from "node:stream";
import { attachments, messages, type Db } from "@openagentinbox/db";
import { nodeReadable } from "@openagentinbox/mail-engine";
import type { AttachmentStorage } from "@openagentinbox/storage";
import { inArray } from "drizzle-orm";
import type { AuthzService } from "./authz";

export type MailContext = { db: Db; authz: AuthzService; storage: AttachmentStorage };
export type MailTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type StoredAttachment = typeof attachments.$inferSelect;

export const attachmentMetadata = {
  id: attachments.id,
  messageId: attachments.messageId,
  draftId: attachments.draftId,
  filename: attachments.filename,
  contentType: attachments.mimeType,
  sizeBytes: attachments.size,
  contentId: attachments.contentId,
  contentDisposition: attachments.contentDisposition,
  extractionStatus: attachments.extractionStatus,
  extractedText: attachments.extractedText,
};

export function storagePath(organizationId: string, inboxId: string, name: string): string {
  return `mail/${encodeURIComponent(organizationId)}/${encodeURIComponent(inboxId)}/${name}`;
}

export function readStoredObject(storage: AttachmentStorage, key: string): Readable {
  return Readable.from((async function* () {
    yield* nodeReadable(await storage.download(key));
  })(), { objectMode: false });
}

export async function discardUnreferenced(context: Pick<MailContext, "db" | "storage">, keys: readonly string[]) {
  if (!keys.length) return;
  try {
    const [messagesFound, attachmentsFound] = await Promise.all([
      context.db.select({ key: messages.rawStorageKey }).from(messages).where(inArray(messages.rawStorageKey, keys)),
      context.db.select({ key: attachments.storageKey }).from(attachments).where(inArray(attachments.storageKey, keys)),
    ]);
    const referenced = new Set([...messagesFound, ...attachmentsFound].map(({ key }) => key));
    await Promise.allSettled(keys.filter((key) => !referenced.has(key)).map((key) => context.storage.delete(key)));
  } catch {
    // Keep staged objects if the database cannot confirm that a transaction rolled back.
  }
}

const inlineTypes = new Set(["image/avif", "image/gif", "image/jpeg", "image/png", "image/webp"]);

export function inlineAttachmentPath(attachmentId: string, mimeType: string): string | undefined {
  return inlineTypes.has(mimeType.toLowerCase()) ? `/api/attachments/${encodeURIComponent(attachmentId)}?inline=1` : undefined;
}
