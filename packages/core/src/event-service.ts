import { randomBytes } from "node:crypto";
import {
  apikey, eventSubscriptions, inboxes, labels, mcpEventSubscriptions as mcpSubs, oauthAccessToken, oauthClient,
  outboxEvents, webhookDeliveries, encryptSecret, type Db,
} from "@openagentinbox/db";
import { ForbiddenError, NotFoundError, ValidationError, type ActorContext } from "@openagentinbox/shared";
import { assertSafeExternalUrl } from "@openagentinbox/shared/ssrf";
import { and, desc, eq, exists, gt, gte, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { z } from "zod";
import type { AuthzService } from "./authz";
import {
  canonicalEventType, createSubscriptionSchema, eventListSchema, eventMetadata, eventTypeVariants, renewSubscriptionSchema,
  mcpSubscriptionListSchema, subscriptionListSchema, subscriptionLocatorSchema, webhookDeliveryListSchema,
} from "./event-input";
import { visibleInboxPredicate } from "./inbox-service";
import { decodeMailCursor, mailPage, parseMailInput } from "./mail-input";
import type { MailTransaction } from "./mail-storage";
import { McpEventService, type McpEventOptions } from "./mcp-event-service";

type Subscription = typeof eventSubscriptions.$inferSelect;
type QueryDb = Pick<Db, "select">;
const managers = ["owner", "admin"] as const;
const keyOwner = and(eq(mcpSubs.credential, "apiKey"), eq(apikey.id, mcpSubs.credentialId),
  eq(apikey.referenceId, mcpSubs.organizationId), eq(apikey.configId, "organization"));
const tokenOwner = and(eq(mcpSubs.credential, "oauth"), eq(oauthAccessToken.id, mcpSubs.credentialId));
const activeCredential = or(
  and(eq(apikey.enabled, true), or(isNull(apikey.expiresAt), gt(apikey.expiresAt, sql`now()`))),
  and(gt(oauthAccessToken.expiresAt, sql`now()`), isNull(oauthAccessToken.revoked), sql`${oauthClient.disabled} is not true`),
);

function expiry(value: string): Date {
  const date = new Date(value);
  if (date <= new Date() || date.getTime() > Date.now() + 365 * 86400_000) {
    throw new ValidationError("Subscription expiration must be within the next year");
  }
  return date;
}

export function subscriptionLabelIds(filters: Subscription["filters"]): string[] {
  return Array.isArray(filters.labelIds) ? filters.labelIds.filter((value): value is string => typeof value === "string") : [];
}

function subscriptionView(row: Subscription) {
  return {
    id: row.id, organizationId: row.organizationId, inboxId: row.inboxId, targetUrl: row.targetUrl,
    eventTypes: row.eventTypes.map(canonicalEventType), labelIds: subscriptionLabelIds(row.filters),
    expiresAt: row.expiresAt, revokedAt: row.revokedAt, createdAt: row.createdAt, updatedAt: row.updatedAt,
  };
}

export class EventService {
  readonly mcp: McpEventService;

  constructor(
    private readonly db: Db,
    private readonly authz: AuthzService,
    private readonly options: McpEventOptions = {},
  ) {
    this.mcp = new McpEventService(db, options);
  }

  async listEvents(actor: ActorContext, input: z.input<typeof eventListSchema>) {
    const data = parseMailInput(eventListSchema, input);
    await this.listAccess(actor, data.organizationId, data.inboxId, "events:read");
    const cursor = decodeMailCursor(data.cursor);
    const time = sql<Date>`date_trunc('milliseconds', ${outboxEvents.occurredAt})`;
    const rows = await this.db.select().from(outboxEvents).where(and(
      eq(outboxEvents.organizationId, data.organizationId),
      data.inboxId ? eq(outboxEvents.inboxId, data.inboxId) : or(
        this.visible(actor, data.organizationId, outboxEvents.inboxId),
        !actor.inboxIds && !actor.domainIds ? isNull(outboxEvents.inboxId) : undefined,
      ),
      data.eventTypes ? inArray(outboxEvents.eventType, [...new Set(data.eventTypes.flatMap(eventTypeVariants))]) : undefined,
      data.from ? gte(outboxEvents.occurredAt, new Date(data.from)) : undefined,
      data.to ? lte(outboxEvents.occurredAt, new Date(data.to)) : undefined,
      cursor ? or(sql`${time} < ${cursor[0].toISOString()}::timestamptz`,
        and(sql`${time} = ${cursor[0].toISOString()}::timestamptz`, lt(outboxEvents.id, cursor[1]))) : undefined,
    )).orderBy(desc(time), desc(outboxEvents.id)).limit(data.limit + 1);
    return mailPage(rows.map(({ id, organizationId, inboxId, eventType, occurredAt, metadata }) => ({
      id, organizationId, inboxId, eventType: canonicalEventType(eventType), occurredAt, metadata: eventMetadata(metadata),
    })), data.limit, ({ occurredAt }) => occurredAt);
  }

  async listSubscriptions(actor: ActorContext, input: z.input<typeof subscriptionListSchema>) {
    const data = parseMailInput(subscriptionListSchema, input);
    await this.listAccess(actor, data.organizationId, data.inboxId, "events:manage");
    const cursor = decodeMailCursor(data.cursor);
    const time = sql<Date>`date_trunc('milliseconds', ${eventSubscriptions.createdAt})`;
    const orgAccess = await this.canManageOrganization(actor, data.organizationId);
    const rows = await this.db.select().from(eventSubscriptions).where(and(
      eq(eventSubscriptions.organizationId, data.organizationId),
      data.inboxId ? eq(eventSubscriptions.inboxId, data.inboxId)
        : orgAccess ? undefined : this.visible(actor, data.organizationId, eventSubscriptions.inboxId, "manage"),
      cursor ? or(sql`${time} < ${cursor[0].toISOString()}::timestamptz`,
        and(sql`${time} = ${cursor[0].toISOString()}::timestamptz`, lt(eventSubscriptions.id, cursor[1]))) : undefined,
    )).orderBy(desc(time), desc(eventSubscriptions.id)).limit(data.limit + 1);
    return mailPage(rows.map(subscriptionView), data.limit, (row) => row.createdAt);
  }

  // Workspace oversight is session-only. MCP callers manage their own
  // principal's subscriptions through the native events methods.
  private async requireMcpManager(actor: ActorContext, organizationId: string, db: QueryDb = this.db) {
    if (actor.credential !== "session") throw new ForbiddenError();
    await this.authz.requireOrganization(actor, organizationId, managers, "events:manage", db);
  }

  async hasActiveMcpSubscription(actor: ActorContext, organizationId: string) {
    await this.requireMcpManager(actor, organizationId);
    const [row] = await this.db.select({ id: mcpSubs.id }).from(mcpSubs)
      .leftJoin(apikey, keyOwner).leftJoin(oauthAccessToken, tokenOwner)
      .leftJoin(oauthClient, eq(oauthClient.clientId, oauthAccessToken.clientId))
      .where(and(eq(mcpSubs.organizationId, organizationId), isNull(mcpSubs.revokedAt),
        gt(mcpSubs.expiresAt, sql`now()`), activeCredential)).limit(1);
    return Boolean(row);
  }

  async listMcpSubscriptions(actor: ActorContext, input: z.input<typeof mcpSubscriptionListSchema>) {
    const data = parseMailInput(mcpSubscriptionListSchema, input);
    await this.requireMcpManager(actor, data.organizationId);
    const cursor = decodeMailCursor(data.cursor);
    const time = sql<Date>`date_trunc('milliseconds', ${mcpSubs.expiresAt})`;
    const rows = await this.db.select({
      id: mcpSubs.id, name: mcpSubs.name, targetUrl: mcpSubs.targetUrl, principal: mcpSubs.principal,
      keyName: apikey.name, clientName: oauthClient.name, expiresAt: mcpSubs.expiresAt,
      status: sql<"revoked" | "expired" | "active" | "inactive">`case
        when ${mcpSubs.revokedAt} is not null then 'revoked'
        when ${mcpSubs.expiresAt} <= now() then 'expired'
        when ${activeCredential} then 'active' else 'inactive' end`,
      lastDeliveryAt: mcpSubs.lastDeliveryAt, lastResponseStatus: mcpSubs.lastResponseStatus,
    }).from(mcpSubs).leftJoin(apikey, keyOwner).leftJoin(oauthAccessToken, tokenOwner)
      .leftJoin(oauthClient, eq(oauthClient.clientId, oauthAccessToken.clientId))
      .where(and(eq(mcpSubs.organizationId, data.organizationId),
        cursor ? or(sql`${time} < ${cursor[0].toISOString()}::timestamptz`,
          and(sql`${time} = ${cursor[0].toISOString()}::timestamptz`, lt(mcpSubs.id, cursor[1]))) : undefined))
      .orderBy(desc(time), desc(mcpSubs.id)).limit(data.limit + 1);
    return mailPage(rows.map(({ targetUrl, keyName, clientName, principal, ...row }) => ({
      ...row, host: new URL(targetUrl).host, principalName: keyName ?? clientName ?? principal.slice(0, 12),
    })), data.limit, (row) => row.expiresAt);
  }

  async revokeMcpSubscription(actor: ActorContext, input: z.input<typeof subscriptionLocatorSchema>) {
    const data = parseMailInput(subscriptionLocatorSchema, input);
    return this.db.transaction(async (tx) => {
      await this.requireMcpManager(actor, data.organizationId, tx);
      const [row] = await tx.update(mcpSubs).set({ revokedAt: new Date() }).where(and(
        eq(mcpSubs.organizationId, data.organizationId), eq(mcpSubs.id, data.subscriptionId), isNull(mcpSubs.revokedAt),
      )).returning({ id: mcpSubs.id });
      if (!row) throw new NotFoundError();
      return row;
    });
  }

  async createSubscription(actor: ActorContext, input: z.input<typeof createSubscriptionSchema>) {
    const data = parseMailInput(createSubscriptionSchema, input);
    await this.manageScope(actor, data.organizationId, data.inboxId);
    const expiresAt = expiry(data.expiresAt);
    const { url } = await assertSafeExternalUrl(data.targetUrl, this.options.resolveHostname);
    if (url.hash) throw new ValidationError("Webhook target URL cannot contain a fragment");
    const labelIds = [...new Set(data.labelIds ?? [])];
    const signingSecret = `whsec_${randomBytes(32).toString("base64")}`;
    return this.db.transaction(async (tx) => {
      await this.manageScope(actor, data.organizationId, data.inboxId, tx);
      if (labelIds.length) {
        const records = await tx.select({ id: labels.id }).from(labels).innerJoin(inboxes, eq(inboxes.id, labels.inboxId))
          .where(and(eq(inboxes.organizationId, data.organizationId), inArray(labels.id, labelIds),
            data.inboxId ? eq(inboxes.id, data.inboxId) : undefined));
        if (records.length !== labelIds.length) throw new NotFoundError("Subscription label unavailable");
      }
      const [created] = await tx.insert(eventSubscriptions).values({
        organizationId: data.organizationId, inboxId: data.inboxId,
        eventTypes: [...new Set(data.eventTypes.map(canonicalEventType))],
        targetUrl: url.href, filters: { labelIds }, expiresAt,
        encryptedSigningSecret: encryptSecret(signingSecret, this.options.encryptionKey),
      }).returning();
      if (!created) throw new Error("Subscription creation did not return a record");
      return { ...subscriptionView(created), signingSecret };
    });
  }

  async renewSubscription(actor: ActorContext, input: z.input<typeof renewSubscriptionSchema>) {
    const data = parseMailInput(renewSubscriptionSchema, input);
    const expiresAt = expiry(data.expiresAt);
    return this.change(actor, data, { expiresAt }, true);
  }

  async revokeSubscription(actor: ActorContext, input: z.input<typeof subscriptionLocatorSchema>) {
    const data = parseMailInput(subscriptionLocatorSchema, input);
    return this.change(actor, data, { revokedAt: new Date() }, false);
  }

  async listWebhookDeliveries(actor: ActorContext, input: z.input<typeof webhookDeliveryListSchema>) {
    const data = parseMailInput(webhookDeliveryListSchema, input);
    const row = await this.findSubscription(this.db, data);
    await this.manageScope(actor, row.organizationId, row.inboxId);
    const cursor = decodeMailCursor(data.cursor);
    const time = sql<Date>`date_trunc('milliseconds', ${webhookDeliveries.createdAt})`;
    const logs = await this.db.select().from(webhookDeliveries).where(and(
      eq(webhookDeliveries.organizationId, data.organizationId),
      eq(webhookDeliveries.subscriptionId, data.subscriptionId),
      cursor ? or(sql`${time} < ${cursor[0].toISOString()}::timestamptz`,
        and(sql`${time} = ${cursor[0].toISOString()}::timestamptz`, lt(webhookDeliveries.id, cursor[1]))) : undefined,
    )).orderBy(desc(time), desc(webhookDeliveries.id)).limit(data.limit + 1);
    return mailPage(logs, data.limit, ({ createdAt }) => createdAt);
  }

  private async change(
    actor: ActorContext, input: z.output<typeof subscriptionLocatorSchema>,
    changes: { expiresAt: Date } | { revokedAt: Date }, activeOnly: boolean,
  ) {
    return this.db.transaction(async (tx) => {
      const row = await this.findSubscription(tx, input);
      await this.manageScope(actor, row.organizationId, row.inboxId, tx);
      const [updated] = await tx.update(eventSubscriptions).set({ ...changes, updatedAt: new Date() })
        .where(and(eq(eventSubscriptions.id, row.id), eq(eventSubscriptions.organizationId, row.organizationId),
          activeOnly ? isNull(eventSubscriptions.revokedAt) : undefined)).returning();
      if (!updated) throw new NotFoundError();
      return subscriptionView(updated);
    });
  }

  private async findSubscription(db: QueryDb, { organizationId, subscriptionId }: z.output<typeof subscriptionLocatorSchema>) {
    const [row] = await db.select().from(eventSubscriptions)
      .where(and(eq(eventSubscriptions.organizationId, organizationId), eq(eventSubscriptions.id, subscriptionId)));
    if (!row) throw new NotFoundError();
    return row;
  }

  private visible(actor: ActorContext, organizationId: string, inboxColumn: typeof outboxEvents.inboxId | typeof eventSubscriptions.inboxId, permission: "read" | "manage" = "read") {
    return exists(this.db.select({ id: inboxes.id }).from(inboxes)
      .where(and(eq(inboxes.id, inboxColumn), visibleInboxPredicate(actor, organizationId, permission))));
  }

  private async listAccess(actor: ActorContext, organizationId: string, inboxId: string | undefined, scope: "events:read" | "events:manage") {
    this.authz.requireScope(actor, scope);
    if (inboxId) {
      const inbox = await this.authz.requireInbox(actor, inboxId, scope === "events:manage" ? "manage" : "read", scope);
      if (inbox.organizationId !== organizationId) throw new ForbiddenError();
    } else if (!actor.inboxIds) {
      await this.authz.requireOrganization(actor, organizationId, undefined, scope);
    } else {
      if (actor.organizationId && actor.organizationId !== organizationId) throw new ForbiddenError();
    }
  }

  private async manageScope(actor: ActorContext, organizationId: string, inboxId?: string | null, tx?: MailTransaction) {
    if (!inboxId) {
      // A workspace webhook would also receive events from domains outside the key's scope.
      if (actor.domainIds) throw new ForbiddenError();
      await this.authz.requireOrganization(actor, organizationId, managers, "events:manage", tx);
      return;
    }
    const inbox = await this.authz.requireInbox(actor, inboxId, "manage", "events:manage", tx);
    if (inbox.organizationId !== organizationId) throw new ForbiddenError();
  }

  private async canManageOrganization(actor: ActorContext, organizationId: string) {
    try {
      await this.manageScope(actor, organizationId);
      return true;
    } catch (error) {
      if (error instanceof ForbiddenError) return false;
      throw error;
    }
  }
}
