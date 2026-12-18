import { addAbortSignal, Readable } from "node:stream";
import {
  CreateBucketCommand, DeleteObjectCommand, DeleteObjectsCommand, GetObjectCommand, HeadBucketCommand, HeadObjectCommand, ListObjectsV2Command,
  PutObjectCommand, S3Client, S3ServiceException, type BucketLocationConstraint,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { NotFoundError, type ServerEnv } from "@openagentinbox/shared";

export type AttachmentBody = Readable | ReadableStream<Uint8Array>;
export const INBOUND_STAGING_PREFIX = "incoming/";
export const STORAGE_CACHE_PREFIX = "cache/";
export const STORAGE_CACHE_MAX_BYTES = 512 * 1024;
export const STORAGE_CACHE_TTL_MS = {
  avatars: 7 * 24 * 60 * 60_000,
  "avatar-misses": 6 * 60 * 60_000,
} as const;
export type StorageCacheType = keyof typeof STORAGE_CACHE_TTL_MS;

const cacheFolders: Record<StorageCacheType, string> = {
  avatars: "avatars/images/",
  "avatar-misses": "avatars/misses/",
};
const cacheIdPattern = /^[0-9a-f]{64}$/;

function cacheKey(type: StorageCacheType, id: string): string {
  if (!cacheIdPattern.test(id)) throw new Error("Invalid object storage cache ID");
  return `${STORAGE_CACHE_PREFIX}${cacheFolders[type]}${id}`;
}

export interface StorageMetadata {
  key: string;
  sizeBytes: number;
  contentType?: string;
  etag?: string;
  lastModified?: Date;
}

type DownloadOptions = { signal?: AbortSignal; range?: { start: number; end: number } };

export interface AttachmentStorage {
  upload(key: string, body: AttachmentBody, options?: { contentType?: string }): Promise<StorageMetadata>;
  download(key: string, options?: DownloadOptions): Promise<ReadableStream<Uint8Array>>;
  delete(key: string): Promise<void>;
  headObject(key: string): Promise<StorageMetadata | null>;
  checkReady(): Promise<void>;
}

type StorageSettings = Pick<ServerEnv, Extract<keyof ServerEnv, `S3_${string}`>>;

async function* readChunks(body: AttachmentBody): AsyncGenerator<Uint8Array> {
  if (body instanceof Readable) {
    for await (const chunk of body) {
      if (typeof chunk === "string") yield Buffer.from(chunk);
      else if (chunk instanceof Uint8Array) yield chunk;
      else throw new TypeError("Attachment stream must contain bytes");
    }
    return;
  }

  const reader = body.getReader();
  let done = false;
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) yield next.value;
    done = true;
  } finally {
    if (!done) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function isMissingObject(error: unknown): boolean {
  return error instanceof S3ServiceException
    && (error.name === "NoSuchKey" || error.name === "NotFound");
}

export class S3AttachmentStorage implements AttachmentStorage {
  readonly #client: S3Client;
  readonly #bucket: string;
  readonly #region: string;

  constructor(settings: StorageSettings, private readonly downloadIdleMs = 30_000) {
    this.#bucket = settings.S3_BUCKET;
    this.#region = settings.S3_REGION;
    this.#client = new S3Client({
      endpoint: settings.S3_ENDPOINT,
      region: settings.S3_REGION,
      forcePathStyle: settings.S3_FORCE_PATH_STYLE,
      credentials: { accessKeyId: settings.S3_ACCESS_KEY_ID, secretAccessKey: settings.S3_SECRET_ACCESS_KEY },
      // Keep optional checksum negotiation compatible with S3-compatible endpoints.
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
      requestHandler: { connectionTimeout: 3000, requestTimeout: 30000, throwOnRequestTimeout: true },
    });
  }

  async upload(key: string, body: AttachmentBody, { contentType }: { contentType?: string } = {}): Promise<StorageMetadata> {
    let sizeBytes = 0;
    const measured = Readable.from((async function* () {
      for await (const chunk of readChunks(body)) {
        sizeBytes += chunk.byteLength;
        yield chunk;
      }
    })(), { objectMode: false });
    try {
      const uploaded = await new Upload({
        client: this.#client,
        params: { Bucket: this.#bucket, Key: key, Body: measured, ContentType: contentType },
        queueSize: 2,
        partSize: 8 * 1024 * 1024,
      }).done();
      return { key, sizeBytes, contentType, etag: uploaded.ETag };
    } finally {
      measured.destroy();
      if (body instanceof Readable) body.destroy();
    }
  }

  async download(key: string, options: DownloadOptions = {}): Promise<ReadableStream<Uint8Array>> {
    const timeout = new AbortController();
    const signal = options.signal ? AbortSignal.any([timeout.signal, options.signal]) : timeout.signal;
    const idleError = new DOMException("Object storage download timed out", "TimeoutError");
    const timer = setTimeout(() => timeout.abort(idleError), this.downloadIdleMs);
    timer.unref();
    try {
      signal.throwIfAborted();
      const range = options.range ? `${options.range.start}-${options.range.end}` : undefined;
      const { Body, ContentRange } = await this.#client.send(new GetObjectCommand({
        Bucket: this.#bucket, Key: key, Range: range ? `bytes=${range}` : undefined,
      }), { abortSignal: signal });
      if (!Body) throw new Error("Object storage returned a missing response body");
      if (range && ContentRange?.split("/")[0] !== `bytes ${range}`) {
        if (Body instanceof Readable) Body.destroy();
        else void Body.transformToWebStream().cancel().catch(() => undefined);
        throw new Error("Object storage returned an unexpected byte range");
      }
      const reader = Body.transformToWebStream().getReader();
      let finished = false;
      let onAbort: () => void;
      const finish = (cancel: boolean, reason?: unknown) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        if (cancel) {
          void reader.cancel(reason).catch(() => undefined);
          if (Body instanceof Readable) Body.destroy();
        }
        reader.releaseLock();
      };
      return new ReadableStream<Uint8Array>({
        start(controller) {
          onAbort = () => {
            controller.error(signal.reason);
            finish(true, signal.reason);
          };
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        },
        async pull(controller) {
          try {
            const result = await reader.read();
            if (finished) return;
            if (result.done) {
              finish(false);
              controller.close();
            } else {
              timer.refresh();
              controller.enqueue(result.value);
            }
          } catch (error) {
            if (finished) return;
            finish(true, error);
            controller.error(error);
          }
        },
        cancel(reason) { finish(true, reason); },
      });
    } catch (error) {
      clearTimeout(timer);
      signal.throwIfAborted();
      if (isMissingObject(error)) throw new NotFoundError("Object unavailable");
      throw error;
    }
  }

  async readCache(
    type: StorageCacheType, id: string, signal = AbortSignal.timeout(4000),
  ): Promise<{ bytes: Uint8Array; contentType: string; expiresAt: number } | null> {
    try {
      const { Body, ContentLength, ContentType, LastModified } = await this.#client.send(new GetObjectCommand({
        Bucket: this.#bucket, Key: cacheKey(type, id),
      }), { abortSignal: signal });
      if (!Body) return null;
      const expiresAt = (LastModified?.getTime() ?? 0) + STORAGE_CACHE_TTL_MS[type];
      if (!(expiresAt > Date.now()) || ContentLength === undefined || ContentLength > STORAGE_CACHE_MAX_BYTES || !ContentType) {
        if (Body instanceof Readable) Body.destroy();
        else await Body.transformToWebStream().cancel();
        return null;
      }
      if (Body instanceof Readable) addAbortSignal(signal, Body);
      const bytes = await Body.transformToByteArray();
      return bytes.byteLength === ContentLength && expiresAt > Date.now() ? { bytes, contentType: ContentType, expiresAt } : null;
    } catch (error) {
      if (isMissingObject(error)) return null;
      throw error;
    }
  }

  async writeCache(
    type: StorageCacheType, id: string, bytes: Uint8Array, contentType: string, signal = AbortSignal.timeout(4000),
  ): Promise<void> {
    if (bytes.byteLength > STORAGE_CACHE_MAX_BYTES) throw new Error("Object storage cache entry is too large");
    await this.#client.send(new PutObjectCommand({
      Bucket: this.#bucket, Key: cacheKey(type, id), Body: bytes, ContentType: contentType, ContentLength: bytes.byteLength,
    }), { abortSignal: signal });
  }

  deleteExpiredCache(type: StorageCacheType, startAfter?: string, signal?: AbortSignal): Promise<{ next?: string; failures: number }> {
    const cutoff = new Date(Date.now() - STORAGE_CACHE_TTL_MS[type]);
    return this.#deleteExpiredObjects(`${STORAGE_CACHE_PREFIX}${cacheFolders[type]}`, cutoff, cacheIdPattern, startAfter, signal);
  }

  deleteExpiredInboundStaging(cutoff: Date, startAfter?: string, signal?: AbortSignal): Promise<{ next?: string; failures: number }> {
    return this.#deleteExpiredObjects(INBOUND_STAGING_PREFIX, cutoff, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.eml$/, startAfter, signal);
  }

  deleteExpiredAutomationStaging(
    cutoff: Date, ownedKeys: (keys: string[]) => Promise<Set<string>>, startAfter?: string, signal?: AbortSignal,
  ) {
    const pattern = /^[^/]+\/[^/]+\/automation-staging\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.eml$/;
    return this.#deleteExpiredObjects("mail/", cutoff, pattern, startAfter, signal, ownedKeys);
  }

  async #deleteExpiredObjects(
    prefix: string, cutoff: Date, namePattern: RegExp, startAfter?: string, signal?: AbortSignal,
    ownedKeys?: (keys: string[]) => Promise<Set<string>>,
  ): Promise<{ next?: string; failures: number }> {
    const page = await this.#client.send(new ListObjectsV2Command({
      Bucket: this.#bucket, Prefix: prefix, MaxKeys: 100, StartAfter: startAfter,
    }), { abortSignal: signal });
    const expired = (page.Contents ?? []).flatMap(({ Key, LastModified }) =>
      Key?.startsWith(prefix) && namePattern.test(Key.slice(prefix.length))
        && LastModified && LastModified < cutoff ? [{ Key }] : []);
    const owned = expired.length && ownedKeys ? await ownedKeys(expired.map(item => item.Key)) : undefined;
    const removable = owned ? expired.filter(item => !owned.has(item.Key)) : expired;
    const deleted = removable.length
      ? await this.#client.send(new DeleteObjectsCommand({
        Bucket: this.#bucket, Delete: { Objects: removable, Quiet: true },
      }), { abortSignal: signal })
      : undefined;
    const next = page.IsTruncated ? page.Contents?.at(-1)?.Key : undefined;
    if (page.IsTruncated && (!next || next === startAfter)) throw new Error("Object storage returned an invalid page");
    return { next, failures: deleted?.Errors?.length ?? 0 };
  }

  async delete(key: string): Promise<void> {
    await this.#client.send(new DeleteObjectCommand({ Bucket: this.#bucket, Key: key }));
  }

  async headObject(key: string): Promise<StorageMetadata | null> {
    try {
      const object = await this.#client.send(new HeadObjectCommand({ Bucket: this.#bucket, Key: key }));
      if (object.ContentLength === undefined) throw new Error("Object storage omitted content length");
      return {
        key, sizeBytes: object.ContentLength, contentType: object.ContentType,
        etag: object.ETag, lastModified: object.LastModified,
      };
    } catch (error) {
      if (isMissingObject(error)) return null;
      throw error;
    }
  }

  async checkReady(): Promise<void> {
    await this.#client.send(new HeadBucketCommand({ Bucket: this.#bucket }), {
      abortSignal: AbortSignal.timeout(4000),
    });
  }

  async ensureBucket(): Promise<void> {
    try {
      await this.checkReady();
      return;
    } catch (error) {
      if (!(error instanceof S3ServiceException) || error.$metadata.httpStatusCode !== 404) throw error;
    }

    try {
      await this.#client.send(new CreateBucketCommand({
        Bucket: this.#bucket,
        // S3-compatible stores can advertise locations beyond the AWS region enum.
        ...(this.#region === "us-east-1" ? {} : {
          CreateBucketConfiguration: { LocationConstraint: this.#region as BucketLocationConstraint },
        }),
      }), { abortSignal: AbortSignal.timeout(4000) });
    } catch (error) {
      if (!(error instanceof S3ServiceException) ||
          (error.$metadata.httpStatusCode !== 403 && error.$metadata.httpStatusCode !== 409 &&
           error.name !== "BucketAlreadyOwnedByYou")) throw error;
    }
    await this.checkReady();
  }
}

export function createAttachmentStorage(settings: StorageSettings): S3AttachmentStorage {
  return new S3AttachmentStorage(settings);
}

export class MemoryStreamingStorage implements AttachmentStorage {
  readonly #objects = new Map<string, { chunks: Uint8Array[]; metadata: StorageMetadata }>();

  async upload(key: string, body: AttachmentBody, { contentType }: { contentType?: string } = {}): Promise<StorageMetadata> {
    const chunks: Uint8Array[] = [];
    let sizeBytes = 0;
    for await (const chunk of readChunks(body)) {
      chunks.push(Uint8Array.from(chunk));
      sizeBytes += chunk.byteLength;
    }
    const metadata = { key, sizeBytes, contentType, lastModified: new Date() };
    this.#objects.set(key, { chunks, metadata });
    return structuredClone(metadata);
  }

  async download(key: string, { signal, range }: DownloadOptions = {}): Promise<ReadableStream<Uint8Array>> {
    const object = this.#objects.get(key);
    if (!object) throw new NotFoundError("Object unavailable");
    const chunks = object.chunks.values();
    let position = 0;
    return new ReadableStream({
      pull(controller) {
        signal?.throwIfAborted();
        for (const chunk of chunks) {
          const start = position;
          position += chunk.byteLength;
          if (range && start > range.end) break;
          if (range && position <= range.start) continue;
          controller.enqueue(range ? chunk.slice(Math.max(0, range.start - start), range.end - start + 1) : chunk.slice());
          return;
        }
        controller.close();
      },
    });
  }

  async delete(key: string): Promise<void> {
    this.#objects.delete(key);
  }

  async headObject(key: string): Promise<StorageMetadata | null> {
    return structuredClone(this.#objects.get(key)?.metadata ?? null);
  }

  async checkReady(): Promise<void> {}
}
