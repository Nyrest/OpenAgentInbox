import { createHash } from "node:crypto";
import type { AuthzService } from "@openagentinbox/core";
import { rateLimitWindows, type Db } from "@openagentinbox/db";
import { API_KEY_PREFIX, AppError, RateLimitedError, UnauthorizedError, type ActorContext } from "@openagentinbox/shared";
import { sql } from "drizzle-orm";

export const transportErrorCodes = ["rate_limited", "method_not_allowed", "unsupported_media_type", "payload_too_large"] as const;

export class TransportError extends Error {
  constructor(
    public readonly code: typeof transportErrorCodes[number],
    message: string,
    public readonly status: number,
    public readonly headers?: HeadersInit,
  ) {
    super(message);
  }
}

export interface AuthenticatedRateLimiter {
  consume(credential: string): Promise<void>;
}

export type MachineRateLimiterOptions = {
  limit?: number;
  windowMs?: number;
};

export class MachineRateLimiter implements AuthenticatedRateLimiter {
  private readonly limit: number;
  private readonly window: number;

  constructor(private readonly db: Db, options: MachineRateLimiterOptions = {}) {
    this.limit = options.limit ?? 120;
    this.window = options.windowMs ?? 60_000;
    if (!Number.isInteger(this.limit) || this.limit < 1 || this.limit >= 2_147_483_647
        || !Number.isSafeInteger(this.window) || this.window < 1) {
      throw new RangeError("Invalid machine rate-limit configuration");
    }
  }

  async consume(key: string): Promise<void> {
    const now = sql`statement_timestamp()`;
    const resetAt = sql`${rateLimitWindows.windowStart} + ${this.window}::double precision * interval '1 millisecond'`;
    const [hit] = await this.db.insert(rateLimitWindows).values({ key, windowStart: now, count: 1 })
      .onConflictDoUpdate({
        target: rateLimitWindows.key,
        set: {
          windowStart: sql`case when ${resetAt} <= ${now} then ${now} else ${rateLimitWindows.windowStart} end`,
          count: sql`case when ${resetAt} <= ${now} then 1
            when ${rateLimitWindows.count} > ${this.limit} then ${rateLimitWindows.count}
            else ${rateLimitWindows.count} + 1 end`,
        },
      }).returning({
        count: rateLimitWindows.count,
        retryAfter: sql<number>`greatest(1, ceil(extract(epoch from (${resetAt} - ${now}))))::int`,
      });
    if (!hit) throw new Error("Rate limit update returned no row");
    if (hit.count > this.limit) {
      throw new TransportError("rate_limited", "Too many requests", 429, { "retry-after": String(hit.retryAfter) });
    }
  }
}

export function credentialFingerprint(request: Request, actor: ActorContext): string {
  const credential = actor.credentialId
    ?? request.headers.get("x-api-key")
    ?? /^Bearer ([^\s,]+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!credential) throw new UnauthorizedError();
  return createHash("sha256").update(actor.credential).update("\0").update(credential).digest("hex");
}

export async function authenticateMachine(
  request: Request,
  authz: Pick<AuthzService, "authenticate">,
  throttle: AuthenticatedRateLimiter,
  options: { resourceUrl?: string } = {},
): Promise<ActorContext> {
  const key = request.headers.get("x-api-key");
  const bearer = request.headers.get("authorization");
  if ((key === null) === (bearer === null) || !/^[\x21-\x7e ]{1,8192}$/.test(key ?? bearer ?? "")) {
    throw new UnauthorizedError();
  }
  if (key && /[\s,]/.test(key)) throw new UnauthorizedError();

  const bearerToken = /^Bearer ([^\s,]+)$/i.exec(bearer ?? "")?.[1];
  const apiKey = key ?? (bearerToken?.startsWith(API_KEY_PREFIX) ? bearerToken : undefined);
  const headers = new Headers();
  if (apiKey !== undefined) headers.set("x-api-key", apiKey);
  else if (bearerToken) headers.set("authorization", `Bearer ${bearerToken}`);
  else throw new UnauthorizedError();
  const actor = await authz.authenticate(headers);
  if (actor.credential !== (apiKey !== undefined ? "apiKey" : "oauth")) throw new UnauthorizedError();
  const audiences = actor.audiences;
  if (actor.credential === "oauth" && options.resourceUrl && !audiences?.includes(options.resourceUrl)) {
    throw new UnauthorizedError();
  }
  await throttle.consume(credentialFingerprint(request, actor));
  return actor;
}

export function transportErrorResponse(error: unknown, options: { resourceMetadataUrl?: string } = {}): Response {
  const recognized = error instanceof AppError || error instanceof TransportError;
  const status = recognized ? error.status : 500;
  const headers = new Headers(error instanceof TransportError ? error.headers : undefined);
  headers.set("cache-control", "no-store");
  if (error instanceof RateLimitedError) headers.set("retry-after", String(error.retryAfter));
  if (status === 401) {
    const uri = options.resourceMetadataUrl?.replace(/["\\\r\n]/g, "");
    headers.set("www-authenticate", uri
      ? `Bearer realm="OpenAgentInbox", resource_metadata="${uri}"`
      : 'Bearer realm="OpenAgentInbox"');
  }
  return Response.json({
    error: {
      code: recognized ? error.code : "internal_error",
      message: recognized ? error.message : "Internal server error",
    },
  }, { status, headers });
}
