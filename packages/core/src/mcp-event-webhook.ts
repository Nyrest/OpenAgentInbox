import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  backgroundJobs, decryptSecret, mcpEventSubscriptions as subscriptions, type Db,
} from "@openagentinbox/db";
import { ForbiddenError, SsrfBlockedError } from "@openagentinbox/shared";
import { pinnedHttpRequest } from "@openagentinbox/shared/pinned-http";
import { assertSafeExternalUrl, type HostResolver } from "@openagentinbox/shared/ssrf";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { Webhook } from "standardwebhooks";
import { z } from "zod";
import { mcpEventFilters } from "./event-input";
import { eventOrganization, liveActor, readEventPage, replayWindow } from "./mcp-event-feed";

export type McpEventOptions = {
  encryptionKey?: string;
  resolveHostname?: HostResolver;
  request?: typeof pinnedHttpRequest;
};

export class CallbackEndpointError extends Error {
  constructor(readonly reason: string) { super("CallbackEndpointError"); }
}

function signedHeaders(id: string, eventId: string, body: string, secrets: string[]) {
  const now = new Date();
  return {
    "Content-Type": "application/json",
    "webhook-id": eventId,
    "webhook-timestamp": String(Math.floor(now.getTime() / 1000)),
    "webhook-signature": secrets.map((key) => new Webhook(key).sign(eventId, now, body)).join(" "),
    "X-MCP-Subscription-Id": id,
  };
}

export async function verifyCallback(
  options: McpEventOptions, id: string, url: string, secret: string, cached?: Date,
) {
  const challenge = randomBytes(32).toString("base64url");
  const body = JSON.stringify({ type: "verification", challenge });
  const timeout = AbortSignal.timeout(5000);
  try {
    await assertSafeExternalUrl(url, options.resolveHostname);
    if (cached) return cached;
    const response = await (options.request ?? pinnedHttpRequest)(url, {
      method: "POST", body, maxResponseBytes: 4096, timeoutMs: 5000, signal: timeout,
      resolveHostname: options.resolveHostname,
      headers: signedHeaders(id, "msg_verification_" + crypto.randomUUID(), body, [secret]),
    });
    if (!response.ok) throw new CallbackEndpointError(response.status >= 500 ? "http_5xx"
      : response.status >= 400 ? "http_4xx" : "challenge_failed");
    const echo = z.object({ challenge: z.string() }).safeParse(await response.json().catch(() => null));
    const bytes = Buffer.from(echo.data?.challenge ?? "");
    if (bytes.length !== challenge.length || !timingSafeEqual(bytes, Buffer.from(challenge))) {
      throw new CallbackEndpointError("challenge_failed");
    }
    timeout.throwIfAborted();
    return new Date();
  } catch (error) {
    if (error instanceof CallbackEndpointError) throw error;
    const code = (error as NodeJS.ErrnoException)?.code ?? "";
    if (timeout.aborted || code === "ETIMEDOUT") throw new CallbackEndpointError("timeout");
    if (/TLS|CERT/.test(code)) throw new CallbackEndpointError("tls_error");
    throw new CallbackEndpointError("connection_refused");
  }
}

// One leased job per subscription generation, independent of published_at.
// This covers replay and live fan-out without a race at the handoff. Never
// queue the next occurrence ahead of a retry or advance past a failed POST.
export async function dispatchMcpEvents(db: Db, jobType: string) {
  // A worker can lose its final lease before the handler records a failure.
  // Retire that generation so a refresh can start a clean lease chain.
  await db.execute(sql`
    update mcp_event_subscriptions sub set revoked_at = now()
    from background_jobs job where job.job_type = ${jobType} and job.status = 'failed'
      and sub.organization_id = job.organization_id and job.idempotency_key = 'mcp:' || sub.generation
      and sub.revoked_at is null
  `);
  const result = await db.execute(sql`
    insert into background_jobs (id, job_type, organization_id, payload, idempotency_key, max_attempts)
    select gen_random_uuid()::text, ${jobType}, sub.organization_id,
      jsonb_build_object('mcpSubscriptionId', sub.id, 'generation', sub.generation), 'mcp:' || sub.generation, 8
    from mcp_event_subscriptions sub
    join event_positions positions on positions.organization_id = sub.organization_id
    left join background_jobs job on job.job_type = ${jobType}
      and job.organization_id = sub.organization_id and job.idempotency_key = 'mcp:' || sub.generation
    where sub.revoked_at is null and sub.expires_at > now() and sub.position < positions.head
      and (job.id is null or job.status = 'completed')
    order by sub.expires_at, sub.id limit 100
    on conflict (organization_id, job_type, idempotency_key) do update
    set status = 'pending', attempts = 0, run_at = now(), updated_at = now()
    where background_jobs.status = 'completed'
    returning id
  `);
  return result.rows.length;
}

type Job = typeof backgroundJobs.$inferSelect;

export async function deliverMcpEvent(db: Db, options: McpEventOptions, job: Job, signal?: AbortSignal) {
  const { mcpSubscriptionId, generation } = job.payload;
  if (!job.organizationId || !job.lockToken || typeof mcpSubscriptionId !== "string" || typeof generation !== "string") return {};
  const active = and(eq(subscriptions.id, mcpSubscriptionId), eq(subscriptions.organizationId, job.organizationId),
    eq(subscriptions.generation, generation), isNull(subscriptions.revokedAt), gt(subscriptions.expiresAt, sql`now()`),
    sql`exists (select 1 from ${backgroundJobs} where id = ${job.id} and status = 'running'
      and lock_token = ${job.lockToken} and lease_expires_at > now())`);
  const [sub] = await db.select().from(subscriptions).where(active);
  if (!sub) return {};
  const current = and(active, eq(subscriptions.credentialId, sub.credentialId), eq(subscriptions.position, sub.position),
    eq(subscriptions.encryptedSigningSecret, sub.encryptedSigningSecret));
  // A scan with no matching events must preserve the last actual POST result.
  let delivery: { lastDeliveryAt: Date; lastResponseStatus: number | null } | undefined;
  const deactivate = async () => {
    await db.update(subscriptions).set({ ...delivery, revokedAt: new Date() }).where(current);
    return {};
  };
  const retry = async () => {
    if (job.attempts >= job.maxAttempts) return deactivate();
    if (delivery) await db.update(subscriptions).set(delivery).where(current);
    return { retryAt: new Date(Date.now() + Math.min(3600_000, 30_000 * 2 ** (job.attempts - 1))) };
  };

  try {
    const actor = await liveActor(db, sub, sub.organizationId);
    const pinned = typeof job.payload.mcpPosition === "string" ? BigInt(job.payload.mcpPosition) : 0n;
    const retryPosition = pinned > sub.position ? pinned : undefined;
    const filters = mcpEventFilters.parse(sub.filters.arguments);
    const page = await readEventPage(db, actor, {
      arguments: filters, name: sub.name, cursor: String(sub.position),
    }, 1, replayWindow.optional().parse(sub.filters.backlog), retryPosition);
    const event = page.events[0];
    if (retryPosition && event?.cursor !== String(retryPosition)) return deactivate();
    if (event) {
      const body = JSON.stringify(event);
      if (Buffer.byteLength(body) <= 256 * 1024) {
        await assertSafeExternalUrl(sub.targetUrl, options.resolveHostname);
        // Grants can change during DNS resolution. Recheck this exact inbox,
        // including retries where the original label filter no longer matches.
        await eventOrganization(db, await liveActor(db, sub, sub.organizationId), {
          organizationId: sub.organizationId, domainId: filters.domainId, inboxId: event.data.inboxId,
        });
        const [ready] = await db.select({ id: subscriptions.id }).from(subscriptions).where(current);
        if (!ready) return {};
        if (!retryPosition) {
          const [saved] = await db.update(backgroundJobs).set({ payload: { ...job.payload, mcpPosition: event.cursor } })
            .where(and(eq(backgroundJobs.id, job.id), eq(backgroundJobs.lockToken, job.lockToken),
              gt(backgroundJobs.leaseExpiresAt, sql`now()`))).returning({ id: backgroundJobs.id });
          if (!saved) return {};
        }
        const secrets = [decryptSecret(sub.encryptedSigningSecret, options.encryptionKey)];
        if (sub.previousSecret && sub.rotateUntil && sub.rotateUntil > new Date()) {
          secrets.push(decryptSecret(sub.previousSecret, options.encryptionKey));
        }
        signal?.throwIfAborted();
        delivery = { lastDeliveryAt: new Date(), lastResponseStatus: null };
        const response = await (options.request ?? pinnedHttpRequest)(sub.targetUrl, {
          method: "POST", body, timeoutMs: 10_000, maxResponseBytes: 0, signal, resolveHostname: options.resolveHostname,
          headers: signedHeaders(sub.id, event.eventId, body, secrets),
        });
        delivery.lastResponseStatus = response.status;
        if (response.status === 410) return deactivate();
        if (!response.ok && response.status !== 413) return retry();
      }
    }
    await db.update(subscriptions).set({ ...delivery, position: BigInt(page.cursor) }).where(current);
    return page.hasMore ? { repeatAt: new Date() } : {};
  } catch (error) {
    if (error instanceof ForbiddenError || error instanceof SsrfBlockedError) return deactivate();
    return retry();
  }
}
