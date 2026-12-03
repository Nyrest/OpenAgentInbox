import { createHash } from "node:crypto";
import type { AuthzService } from "@openagentinbox/core";
import { API_KEY_PREFIX, AppError, RateLimitedError, UnauthorizedError, type ActorContext } from "@openagentinbox/shared";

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
  consume(credential: string): void;
}

export type MachineRateLimiterOptions = {
  limit?: number;
  windowMs?: number;
  maxCredentials?: number;
  now?: () => number;
};

export class MachineRateLimiter implements AuthenticatedRateLimiter {
  private readonly entries = new Map<string, { used: number; resetAt: number }>();
  private readonly limit: number;
  private readonly window: number;
  private readonly capacity: number;
  private readonly now: () => number;
  private sweepAt = 0;

  constructor(options: MachineRateLimiterOptions = {}) {
    this.limit = options.limit ?? 120;
    this.window = options.windowMs ?? 60_000;
    this.capacity = options.maxCredentials ?? 20_000;
    this.now = options.now ?? Date.now;
    if ([this.limit, this.window, this.capacity].some((value) => !Number.isSafeInteger(value) || value < 1)) {
      throw new RangeError("Invalid machine rate-limit configuration");
    }
  }

  consume(key: string): void {
    const now = this.now();
    if (now >= this.sweepAt) {
      for (const [stored, entry] of this.entries) {
        if (entry.resetAt <= now) this.entries.delete(stored);
      }
      this.sweepAt = now + this.window;
    }
    const entry = this.entries.get(key);
    if ((!entry || entry.resetAt <= now) && (entry || this.entries.size < this.capacity)) {
      this.entries.set(key, { used: 1, resetAt: now + this.window });
      return;
    }
    if (!entry || entry.used >= this.limit) {
      const seconds = Math.max(1, Math.ceil(((entry?.resetAt ?? this.sweepAt) - now) / 1000));
      throw new TransportError("rate_limited", "Too many requests", 429, { "retry-after": String(seconds) });
    }
    entry.used++;
  }
}

export const defaultMachineRateLimiter = new MachineRateLimiter();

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
  throttle: AuthenticatedRateLimiter = defaultMachineRateLimiter,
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
  throttle.consume(credentialFingerprint(request, actor));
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
