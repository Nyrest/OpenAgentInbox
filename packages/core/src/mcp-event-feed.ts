import { createHash } from "node:crypto";
import {
  apikey, deliveryEvents, eventPositions, inboxes, labels, messageLabels, oauthAccessToken, oauthClient,
  outboundAttempts, outboxEvents, session, type Db,
} from "@openagentinbox/db";
import { apiKeyRestrictionsSchema, ForbiddenError, scopeSchema, ValidationError, type ActorContext } from "@openagentinbox/shared";
import { and, eq, exists, gt, gte, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  eventMetadata, eventTypeVariants, mcpEventPayload, type McpEventFilters, type mcpEventReplay,
} from "./event-input";
import { visibleInboxPredicate } from "./inbox-service";

type Reader = Pick<Db, "select" | "selectDistinct">;
export type Replay = z.infer<typeof mcpEventReplay>;
export type EventOwner = { principal: string; credential: "apiKey" | "oauth"; credentialId: string };

export function digest(parts: unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("base64url");
}

export function requireEventRead(actor: ActorContext) {
  if (actor.credential === "session" || !actor.scopes.includes("events:read")) throw new ForbiddenError();
}

// Better Auth's opaque token introspection has no jti. Look up its SHA-256
// digest once at the authenticated boundary and persist only the row ID.
export async function eventOwner(db: Reader, actor: ActorContext, tokenHash?: string): Promise<EventOwner> {
  requireEventRead(actor);
  if (actor.credential === "apiKey" && actor.credentialId) {
    return { principal: digest(["key", actor.credentialId]), credential: "apiKey", credentialId: actor.credentialId };
  }
  if (actor.credential !== "oauth" || !actor.userId || !tokenHash) throw new ForbiddenError();
  const [token] = await db.select({ id: oauthAccessToken.id, clientId: oauthAccessToken.clientId })
    .from(oauthAccessToken).where(and(eq(oauthAccessToken.token, tokenHash), eq(oauthAccessToken.userId, actor.userId)));
  if (!token) throw new ForbiddenError();
  return { principal: digest(["oauth", actor.userId, token.clientId]), credential: "oauth", credentialId: token.id };
}

const keyPermissions = z.object({ openagentinbox: scopeSchema.array() });
function decode(value: string | null): unknown {
  try { return value === null ? {} : JSON.parse(value); } catch { return null; }
}

// Rebuild a read-only actor from live grants. No bearer tokens or reusable
// keys are stored with the subscription. visibleInboxPredicate checks user
// status, membership, role, and individual inbox grants on every read.
export async function liveActor(db: Reader, owner: EventOwner, organizationId: string): Promise<ActorContext & { validUntil: Date | null }> {
  if (owner.credential === "apiKey") {
    const [key] = await db.select({ permissions: apikey.permissions, metadata: apikey.metadata, expiresAt: apikey.expiresAt })
      .from(apikey).where(and(eq(apikey.id, owner.credentialId), eq(apikey.referenceId, organizationId),
        eq(apikey.configId, "organization"), eq(apikey.enabled, true),
        or(isNull(apikey.expiresAt), gt(apikey.expiresAt, new Date()))));
    if (!key || owner.principal !== digest(["key", owner.credentialId])) throw new ForbiddenError();
    const scopes = keyPermissions.safeParse(decode(key.permissions)).data?.openagentinbox;
    const filters = apiKeyRestrictionsSchema.safeParse(decode(key.metadata));
    if (!scopes?.includes("events:read") || !filters.success) throw new ForbiddenError();
    return {
      credential: "apiKey", userId: null, organizationId, scopes: ["events:read"], validUntil: key.expiresAt,
      domainIds: filters.data.domainIds ?? undefined, inboxIds: filters.data.inboxIds,
    };
  }
  const [token] = await db.select({
    userId: oauthAccessToken.userId, clientId: oauthAccessToken.clientId, scopes: oauthAccessToken.scopes,
    expiresAt: oauthAccessToken.expiresAt, sessionUntil: session.expiresAt,
  }).from(oauthAccessToken)
    .innerJoin(oauthClient, eq(oauthClient.clientId, oauthAccessToken.clientId))
    .leftJoin(session, eq(session.id, oauthAccessToken.sessionId))
    .where(and(eq(oauthAccessToken.id, owner.credentialId), isNull(oauthAccessToken.revoked),
      gt(oauthAccessToken.expiresAt, new Date()), sql`${oauthClient.disabled} is not true`,
      or(isNull(oauthAccessToken.sessionId), gt(session.expiresAt, new Date()))));
  if (!token?.userId || !token.scopes.includes("events:read")
    || owner.principal !== digest(["oauth", token.userId, token.clientId])) throw new ForbiddenError();
  const validUntil = token.sessionUntil && token.sessionUntil < token.expiresAt ? token.sessionUntil : token.expiresAt;
  return { credential: "oauth", userId: token.userId, organizationId, scopes: ["events:read"], validUntil };
}

function visible(actor: ActorContext, filters: McpEventFilters, organizationId = filters.organizationId) {
  return and(visibleInboxPredicate(actor, organizationId),
    filters.inboxId ? eq(inboxes.id, filters.inboxId) : undefined,
    filters.domainId ? eq(inboxes.domainId, filters.domainId) : undefined);
}

export async function eventOrganization(db: Reader, actor: ActorContext, filters: McpEventFilters) {
  requireEventRead(actor);
  const allowed = visible(actor, filters);
  const orgs = await db.selectDistinct({ id: inboxes.organizationId }).from(inboxes).where(allowed).limit(2);
  if (orgs.length > 1) throw new ValidationError("Specify organizationId");
  const organizationId = orgs[0]?.id;
  if (!organizationId) throw new ForbiddenError();
  if (filters.labelIds?.length) {
    const ids = [...new Set(filters.labelIds)];
    const matches = await db.select({ id: labels.id }).from(labels).innerJoin(inboxes, eq(labels.inboxId, inboxes.id))
      .where(and(allowed, inArray(labels.id, ids)));
    if (matches.length !== ids.length) throw new ForbiddenError();
  }
  return organizationId;
}

// Apply a time limit only to the initial backlog. Provider reports can have
// out-of-order timestamps, so seeking to the first eligible row is insufficient.
export const replayWindow = z.object({ through: z.string(), since: z.iso.datetime() });
type ReplayWindow = z.infer<typeof replayWindow>;

export async function replayStart(db: Reader, organizationId: string, { cursor, maxAgeMs }: Pick<Replay, "cursor" | "maxAgeMs">) {
  const [state] = await db.select().from(eventPositions).where(eq(eventPositions.organizationId, organizationId));
  const head = state?.head ?? 0n;
  let position = cursor == null ? head : BigInt(cursor);
  if (position > head) throw new ValidationError("Invalid cursor");
  let truncated = position < (state?.removedThrough ?? 0n);
  // Retention can have holes (a pending webhook protects an older row).
  // Report a gap but still serve every remaining record after the cursor.
  let window: ReplayWindow | undefined;
  if (cursor != null && maxAgeMs !== undefined && maxAgeMs < Date.now()) {
    const since = new Date(Date.now() - maxAgeMs);
    window = { since: since.toISOString(), through: String(head) };
    const [older] = await db.select({ id: outboxEvents.id }).from(outboxEvents).where(and(
      eq(outboxEvents.organizationId, organizationId), gt(outboxEvents.position, position),
      lte(outboxEvents.position, head), lt(outboxEvents.occurredAt, since))).limit(1);
    if (older) truncated = true;
  }
  if (truncated) {
    const [first] = await db.select({ position: outboxEvents.position }).from(outboxEvents).where(and(
      eq(outboxEvents.organizationId, organizationId), gt(outboxEvents.position, position),
      lte(outboxEvents.position, head), window ? gte(outboxEvents.occurredAt, new Date(window.since)) : undefined))
      .orderBy(outboxEvents.position).limit(1);
    position = first ? first.position - 1n : head;
  }
  return { head, position, truncated, window };
}

type OutboxRow = typeof outboxEvents.$inferSelect;
async function occurrence(db: Reader, row: OutboxRow, name: string) {
  const metadata = eventMetadata(row.metadata);
  const ids = row.metadata.deliveryEventIds;
  let recipients: string[] | undefined;
  if (metadata.messageId && row.inboxId && Array.isArray(ids) && ids.length) {
    const addresses = await db.select({ address: deliveryEvents.recipientAddress }).from(deliveryEvents)
      .innerJoin(outboundAttempts, eq(outboundAttempts.id, deliveryEvents.outboundAttemptId))
      .where(and(eq(outboundAttempts.organizationId, row.organizationId), eq(outboundAttempts.inboxId, row.inboxId),
        eq(outboundAttempts.messageId, metadata.messageId),
        inArray(deliveryEvents.id, ids.filter((id): id is string => typeof id === "string").slice(0, 100))));
    recipients = addresses.flatMap(({ address }) => address && address.length <= 320 ? [address] : []);
    if (recipients.length === 1) metadata.recipient = recipients[0];
    metadata.status ??= name.split(".")[1];
  }
  const data = mcpEventPayload.parse({ organizationId: row.organizationId, inboxId: row.inboxId, ...metadata, recipients });
  return { eventId: row.id, name, timestamp: row.occurredAt.toISOString(), data, cursor: String(row.position) };
}

export async function readEventPage(
  db: Reader, actor: ActorContext, input: Replay, limit: number, backlog?: ReplayWindow, retryPosition?: bigint,
) {
  const filters = input.arguments;
  const organizationId = await eventOrganization(db, actor, filters);
  const start = await replayStart(db, organizationId, input);
  const window = backlog ?? start.window;
  const labelMatch = filters.labelIds && exists(db.select({ id: messageLabels.labelId }).from(messageLabels)
    .where(and(eq(messageLabels.inboxId, outboxEvents.inboxId),
      eq(messageLabels.messageId, sql`${outboxEvents.metadata}->>'messageId'`), inArray(messageLabels.labelId, filters.labelIds))));
  const rows = start.position === start.head ? [] : await db.select({ event: outboxEvents }).from(outboxEvents)
    .innerJoin(inboxes, and(eq(inboxes.id, outboxEvents.inboxId), eq(inboxes.organizationId, outboxEvents.organizationId)))
    .where(and(eq(outboxEvents.organizationId, organizationId), visible(actor, filters, organizationId),
      gt(outboxEvents.position, start.position), lte(outboxEvents.position, start.head),
      inArray(outboxEvents.eventType, eventTypeVariants(input.name)),
      // Retry the original match even if labels were edited after the first
      // POST. The fresh inbox access predicate still applies to every row.
      retryPosition ? gte(outboxEvents.position, retryPosition) : undefined,
      retryPosition && labelMatch ? or(eq(outboxEvents.position, retryPosition), labelMatch) : labelMatch,
      window ? or(gt(outboxEvents.position, BigInt(window.through)), gte(outboxEvents.occurredAt, new Date(window.since))) : undefined))
    .orderBy(outboxEvents.position).limit(limit + 1);
  const hasMore = rows.length > limit;
  const events = await Promise.all(rows.slice(0, limit).map(({ event }) => occurrence(db, event, input.name)));
  return {
    events, hasMore, truncated: start.truncated, start: String(start.position),
    cursor: hasMore ? events[events.length - 1]!.cursor : String(start.head),
  };
}
