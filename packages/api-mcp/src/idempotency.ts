import { createHash } from "node:crypto";
import { apiIdempotency, type Db } from "@openagentinbox/db";
import { AppError, ConflictError, ValidationError } from "@openagentinbox/shared";
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { z } from "zod";

export const idempotencyKeySchema = z.string().trim().min(1).max(200).regex(/^[\x21-\x7e ]+$/);
const lifetime = 24 * 60 * 60 * 1000;

export type IdempotencyKey = {
  credentialHash: string;
  method: string;
  resource: string;
  key: string;
  bodyHash: string;
};

export type MutationReply = { status: number; data: unknown };

export class IdempotencyStore {
  private nextSweepAt = 0;

  constructor(private readonly db: Db) {}

  async execute(
    input: IdempotencyKey,
    options: { replayable: boolean },
    run: () => Promise<MutationReply>,
  ): Promise<MutationReply & { replayed?: true }> {
    const { credentialHash, method, resource, bodyHash, key } = input;
    const keyHash = createHash("sha256").update(key).digest("hex");
    const now = new Date();
    await this.sweep(now);
    const scope = and(eq(apiIdempotency.credentialHash, credentialHash), eq(apiIdempotency.method, method),
      eq(apiIdempotency.resource, resource), eq(apiIdempotency.keyHash, keyHash));
    const expiresAt = new Date(now.valueOf() + lifetime);
    const [reservation] = await this.db.insert(apiIdempotency)
      .values({ credentialHash, method, resource, keyHash, bodyHash, expiresAt })
      .onConflictDoUpdate({
        target: [apiIdempotency.credentialHash, apiIdempotency.method, apiIdempotency.resource, apiIdempotency.keyHash],
        set: { bodyHash, status: null, response: null, createdAt: now, expiresAt },
        setWhere: lt(apiIdempotency.expiresAt, now),
      }).returning({ bodyHash: apiIdempotency.bodyHash, expiresAt: apiIdempotency.expiresAt });

    if (!reservation) {
      const [saved] = await this.db.select({ bodyHash: apiIdempotency.bodyHash, status: apiIdempotency.status, response: apiIdempotency.response })
        .from(apiIdempotency).where(scope);
      if (!saved || saved.bodyHash !== bodyHash) throw new ConflictError("Idempotency key already used with another request");
      if (!saved.status) throw new ConflictError("The original request is in progress or its outcome is unknown");
      if (!options.replayable) throw new ConflictError("Original request completed. Its response is only available once");
      return { status: saved.status, data: saved.response, replayed: true };
    }

    const owned = and(scope, eq(apiIdempotency.expiresAt, reservation.expiresAt));
    let result: MutationReply;
    try {
      result = await run();
    } catch (error) {
      // Core rejects known client errors before committing a mutation. For an
      // ambiguous runtime failure preserve the record and avoid a duplicate write.
      if (error instanceof AppError && error.status < 500) await this.db.delete(apiIdempotency).where(owned);
      throw error;
    }
    await this.db.update(apiIdempotency).set({
      status: result.status,
      response: options.replayable ? jsonValue(result.data) : null,
    }).where(owned);
    return result;
  }

  private async sweep(now: Date) {
    if (now.valueOf() < this.nextSweepAt) return;
    this.nextSweepAt = now.valueOf() + 60_000;
    const expired = this.db.select({ tuple: sql`ctid` }).from(apiIdempotency)
      .where(lt(apiIdempotency.expiresAt, now)).orderBy(apiIdempotency.expiresAt).limit(1_000)
      .for("update", { skipLocked: true });
    const { rows } = await this.db.execute(sql`
      delete from ${apiIdempotency}
      where ${inArray(sql`ctid`, expired)} returning 1
    `);
    if (rows.length === 1_000) this.nextSweepAt = 0;
  }
}

function jsonValue(input: unknown): unknown {
  return input === undefined ? null : JSON.parse(JSON.stringify(input));
}

function sortJson(input: unknown): unknown {
  if (Array.isArray(input)) return input.map(sortJson);
  if (input !== null && typeof input === "object") {
    return Object.fromEntries(Object.entries(input).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => [key, sortJson(value)]));
  }
  return input;
}

export function mutationHash(input: unknown): string {
  return createHash("sha256").update(JSON.stringify(sortJson(jsonValue(input)))).digest("hex");
}

export function contentDigest(value: string | null): string {
  const sha256 = /^sha-256=:([A-Za-z0-9+/]{43}=):$/i.exec(value ?? "")?.[1];
  if (!sha256 || Buffer.from(sha256, "base64").toString("base64") !== sha256) {
    throw new ValidationError("Idempotent uploads require a SHA-256 Content-Digest header");
  }
  return sha256;
}

export function verifyDigest(body: ReadableStream<Uint8Array>, expected: string): ReadableStream<Uint8Array> {
  const hash = createHash("sha256");
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      hash.update(chunk);
      controller.enqueue(chunk);
    },
    flush() {
      if (hash.digest("base64") !== expected) throw new ValidationError("Content-Digest does not match the upload");
    },
  }));
}
