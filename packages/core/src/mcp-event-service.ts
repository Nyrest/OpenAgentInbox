import {
  decryptSecret, encryptSecret, mcpEventStreams as streams, mcpEventSubscriptions as subscriptions, type Db,
} from "@openagentinbox/db";
import { ForbiddenError, NotFoundError, ValidationError, type ActorContext } from "@openagentinbox/shared";
import { and, count, eq, gt, isNull, lte, sql } from "drizzle-orm";
import type { z } from "zod";
import {
  mcpEventCatalog, type mcpEventPoll, type mcpEventStream, type mcpEventSubscribe, type mcpEventUnsubscribe,
} from "./event-input";
import {
  digest, eventOrganization, eventOwner, liveActor, readEventPage, replayStart, requireEventRead, type EventOwner,
} from "./mcp-event-feed";
import { verifyCallback, type McpEventOptions } from "./mcp-event-webhook";

export { CallbackEndpointError, type McpEventOptions } from "./mcp-event-webhook";
export const defaultEventTtlMs = 24 * 3600_000;
export const maxEventTtlMs = 7 * defaultEventTtlMs;
const verificationLifetimeMs = 10 * 60_000;
const rotationGraceMs = 5 * 60_000;
const maxSubscriptions = 100;
const maxStreams = 4;
export const maxStreamMs = 5 * 60_000;

export class EventLimitError extends Error {
  constructor(readonly limit: string, readonly max: number) { super("ResourceExhausted"); }
}

function checkName(name: string) {
  if (!mcpEventCatalog.some((item) => item.name === name)) throw new NotFoundError();
}

function subscriptionId(owner: EventOwner, organizationId: string, input: z.infer<typeof mcpEventUnsubscribe>) {
  // The schema permits only scalar IDs and a flat array. Sort object keys,
  // preserving array order as required by canonical JSON equality.
  const args = Object.entries(input.arguments).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return "sub_" + digest([organizationId, owner.principal, input.delivery.url, input.name, args]);
}

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
async function lockOwner(tx: Transaction, principal: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${principal}, 0))`);
}

export class McpEventService {
  constructor(private readonly db: Db, private readonly options: McpEventOptions) {}

  list(actor: ActorContext) {
    requireEventRead(actor);
    return { events: mcpEventCatalog };
  }

  async poll(actor: ActorContext, input: z.infer<typeof mcpEventPoll>) {
    checkName(input.name);
    const page = await readEventPage(this.db, actor, input, Math.min(100, input.maxEvents ?? 50));
    return {
      events: page.events.map(({ cursor, ...occurrence }) => occurrence),
      cursor: page.cursor, truncated: page.truncated, hasMore: page.hasMore, nextPollMs: 5000,
    };
  }

  async subscribe(actor: ActorContext, input: z.infer<typeof mcpEventSubscribe>, tokenHash?: string) {
    checkName(input.name);
    const owner = await eventOwner(this.db, actor, tokenHash);
    try {
      return await this.activate(actor, owner, input);
    } catch (error) {
      if (error instanceof ForbiddenError) {
        // Access can disappear during verification. Never revoke a replacement
        // OAuth grant or another principal's subscription to the same URL.
        await this.db.update(subscriptions).set({ revokedAt: new Date() }).where(and(
          eq(subscriptions.principal, owner.principal), eq(subscriptions.credentialId, owner.credentialId),
          eq(subscriptions.name, input.name), eq(subscriptions.targetUrl, input.delivery.url),
          sql`${subscriptions.filters}->'arguments' = ${JSON.stringify(input.arguments)}::jsonb`,
          isNull(subscriptions.revokedAt)));
      }
      throw error;
    }
  }

  private async activate(actor: ActorContext, owner: EventOwner, input: z.infer<typeof mcpEventSubscribe>) {
    const organizationId = await eventOrganization(this.db, actor, input.arguments);
    const id = subscriptionId(owner, organizationId, input);
    const { url, secret } = input.delivery;
    const state = await replayStart(this.db, organizationId, input);
    const active = and(eq(subscriptions.principal, owner.principal), isNull(subscriptions.revokedAt),
      gt(subscriptions.expiresAt, sql`now()`));
    const owned = await this.db.select({ id: subscriptions.id }).from(subscriptions).where(active).limit(maxSubscriptions);
    if (owned.length >= maxSubscriptions && !owned.some((row) => row.id === id)) {
      throw new EventLimitError("subscriptions", maxSubscriptions);
    }
    const [cached] = await this.db.select({ verifiedAt: subscriptions.verifiedAt }).from(subscriptions).where(and(
      active, eq(subscriptions.targetUrl, url), gt(subscriptions.verifiedAt, new Date(Date.now() - verificationLifetimeMs)),
    )).limit(1);
    // Never hold a transaction, lock or connection while calling a remote endpoint.
    const verifiedAt = await verifyCallback(this.options, id, url, secret, cached?.verifiedAt);
    return this.db.transaction(async (tx) => {
      await lockOwner(tx, owner.principal);
      const currentActor = await liveActor(tx, owner, organizationId);
      await eventOrganization(tx, currentActor, input.arguments);
      const [existing] = await tx.select().from(subscriptions).where(and(active, eq(subscriptions.id, id))).for("update");
      if (!existing) {
        const [usage] = await tx.select({ total: count() }).from(subscriptions).where(active);
        if (usage && usage.total >= maxSubscriptions) throw new EventLimitError("subscriptions", maxSubscriptions);
      }
      const key = this.options.encryptionKey;
      const rotating = existing && decryptSecret(existing.encryptedSigningSecret, key) !== secret;
      const grace = existing?.rotateUntil && existing.rotateUntil > new Date();
      const ttl = input.ttlMs === null ? maxEventTtlMs : Math.min(input.ttlMs ?? defaultEventTtlMs, maxEventTtlMs);
      const expiresAt = new Date(Math.min(Date.now() + ttl, currentActor.validUntil?.getTime() ?? Infinity));
      const position = existing?.position ?? state.position;
      const values = {
        ...owner, organizationId, name: input.name, targetUrl: url,
        filters: existing?.filters ?? { arguments: input.arguments, backlog: state.window },
        encryptedSigningSecret: rotating || !existing ? encryptSecret(secret, key) : existing.encryptedSigningSecret,
        previousSecret: rotating ? existing.encryptedSigningSecret : grace ? existing.previousSecret : null,
        rotateUntil: rotating ? new Date(Date.now() + rotationGraceMs) : grace ? existing.rotateUntil : null,
        verifiedAt, expiresAt, revokedAt: null, position, generation: existing?.generation ?? crypto.randomUUID(),
        ...(!existing && { lastDeliveryAt: null, lastResponseStatus: null }),
      };
      await tx.insert(subscriptions).values({ id, ...values }).onConflictDoUpdate({ target: subscriptions.id, set: values });
      return { id, refreshBefore: expiresAt.toISOString(), cursor: String(position), truncated: state.truncated };
    });
  }

  async unsubscribe(actor: ActorContext, input: z.infer<typeof mcpEventUnsubscribe>, tokenHash?: string) {
    checkName(input.name);
    const owner = await eventOwner(this.db, actor, tokenHash);
    // Workspace visibility may have changed since activation. Match the original
    // selector across all persisted subscriptions belonging to this principal.
    await this.db.transaction(async (tx) => {
      await lockOwner(tx, owner.principal);
      await tx.update(subscriptions).set({ revokedAt: new Date() }).where(and(
        eq(subscriptions.principal, owner.principal), eq(subscriptions.name, input.name),
        eq(subscriptions.targetUrl, input.delivery.url), isNull(subscriptions.revokedAt),
        sql`${subscriptions.filters}->'arguments' = ${JSON.stringify(input.arguments)}::jsonb`));
    });
    return {};
  }

  async openStream(actor: ActorContext, input: z.infer<typeof mcpEventStream>, requestId: string | number, tokenHash?: string) {
    checkName(input.name);
    const owner = await eventOwner(this.db, actor, tokenHash);
    const organizationId = await eventOrganization(this.db, actor, input.arguments);
    const start = await replayStart(this.db, organizationId, input);
    const principal = owner.principal;
    const id = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + maxStreamMs);
    await this.db.transaction(async (tx) => {
      await lockOwner(tx, principal);
      await tx.delete(streams).where(lte(streams.expiresAt, new Date()));
      const owned = await tx.select({ requestId: streams.requestId }).from(streams).where(eq(streams.principal, principal));
      if (owned.some((row) => row.requestId === JSON.stringify(requestId))) throw new ValidationError("Duplicate request ID");
      if (owned.length >= maxStreams) throw new EventLimitError("streams", maxStreams);
      await tx.insert(streams).values({ id, principal, requestId: JSON.stringify(requestId), expiresAt });
    });
    const lease = and(eq(streams.id, id), eq(streams.principal, principal));
    let cursor = String(start.position);
    return {
      cursor, truncated: start.truncated, expiresAt,
      next: async () => {
        const [open] = await this.db.select({ id: streams.id }).from(streams).where(lease);
        if (!open || expiresAt <= new Date()) return null;
        const currentActor = await liveActor(this.db, owner, organizationId);
        const page = await readEventPage(this.db, currentActor, { ...input, cursor, maxAgeMs: undefined }, 50, start.window);
        cursor = page.cursor;
        return page;
      },
      close: async () => { await this.db.delete(streams).where(lease); },
    };
  }

  async cancelStream(actor: ActorContext, requestId: string | number, tokenHash?: string) {
    const { principal } = await eventOwner(this.db, actor, tokenHash);
    await this.db.delete(streams).where(and(
      eq(streams.principal, principal), eq(streams.requestId, JSON.stringify(requestId))));
  }
}
