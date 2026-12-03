import { Readable } from "node:stream";
import {
  CreateBucketCommand, DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, HeadObjectCommand,
  S3Client, S3ServiceException, type BucketLocationConstraint,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { NotFoundError } from "@openagentinbox/shared";
import { infrastructureEnvSchema } from "@openagentinbox/shared/infrastructure";

export type AttachmentBody = Readable | ReadableStream<Uint8Array>;

export interface StorageMetadata {
  key: string;
  sizeBytes: number;
  contentType?: string;
  etag?: string;
  lastModified?: Date;
}

export interface AttachmentStorage {
  upload(key: string, body: AttachmentBody, options?: { contentType?: string }): Promise<StorageMetadata>;
  download(key: string): Promise<ReadableStream<Uint8Array>>;
  delete(key: string): Promise<void>;
  headObject(key: string): Promise<StorageMetadata | null>;
  checkReady(): Promise<void>;
}

const storageEnvSchema = infrastructureEnvSchema.omit({ DATABASE_URL: true });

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

  constructor(env: NodeJS.ProcessEnv = process.env) {
    const parsed = storageEnvSchema.safeParse(env);
    if (!parsed.success) {
      const fields = parsed.error.issues.map(({ path }) => path.join("."));
      throw new Error(`Invalid object storage environment: ${fields.join(", ")}`);
    }
    const settings = parsed.data;
    this.#bucket = settings.S3_BUCKET;
    this.#region = settings.S3_REGION;
    this.#client = new S3Client({
      endpoint: settings.S3_ENDPOINT,
      region: settings.S3_REGION,
      forcePathStyle: settings.S3_FORCE_PATH_STYLE === "true",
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

  async download(key: string): Promise<ReadableStream<Uint8Array>> {
    try {
      const { Body } = await this.#client.send(new GetObjectCommand({ Bucket: this.#bucket, Key: key }));
      if (!Body) throw new Error("Object storage returned a missing response body");
      return Body.transformToWebStream();
    } catch (error) {
      if (isMissingObject(error)) throw new NotFoundError("Object unavailable");
      throw error;
    }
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
      }));
    } catch (error) {
      if (!(error instanceof S3ServiceException) || error.name !== "BucketAlreadyOwnedByYou") throw error;
    }
    await this.checkReady();
  }
}

export function createAttachmentStorage(env: NodeJS.ProcessEnv = process.env): S3AttachmentStorage {
  return new S3AttachmentStorage(env);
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

  async download(key: string): Promise<ReadableStream<Uint8Array>> {
    const object = this.#objects.get(key);
    if (!object) throw new NotFoundError("Object unavailable");
    const chunks = object.chunks.values();
    return new ReadableStream({
      pull(controller) {
        const chunk = chunks.next();
        if (chunk.done) controller.close();
        else controller.enqueue(chunk.value.slice());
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
