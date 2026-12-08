import {
  deliveryEvents, member, messageRecipients, messages, notifications, outboundAttempts, user,
  type Db, type outboxEvents,
} from "@openagentinbox/db";
import { paginationSchema, ValidationError, type ActorContext } from "@openagentinbox/shared";
import { and, count, desc, eq, exists, inArray, isNull, lt, notExists, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { AuthzService } from "./authz";
import { canonicalEventType } from "./event-input";
import { decodeMailCursor, mailPage, parseMailInput } from "./mail-input";

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
const managers = ["owner", "admin"];
const invitationKind = "organization.invitation";
const failureKind = "message.delivery_failed";
const domainReadyKind = "domain.ready";
const notificationContent = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal(invitationKind), data: z.object({
    invitationId: z.string(), organizationId: z.string(), organizationName: z.string(),
    inviterName: z.string(), role: z.enum(["admin", "member", "viewer"]),
  }) }),
  z.object({ kind: z.literal(failureKind), data: z.object({
    messageId: z.string(), inboxId: z.string(), recipient: z.string().nullable(), subject: z.string(),
  }) }),
  z.object({ kind: z.literal(domainReadyKind), data: z.object({ domainName: z.string() }) }),
]);
type NotificationContent = z.infer<typeof notificationContent>;
type NotificationKind = NotificationContent["kind"];
export const notificationIdsSchema = z.strictObject({ ids: z.array(z.uuid()).max(100) });

export async function notify(
  db: Pick<Db, "insert">, { userIds, organizationId, kind, data }:
    NotificationContent & { userIds: string[]; organizationId?: string },
): Promise<void> {
  const ids = [...new Set(userIds)];
  if (ids.length) await db.insert(notifications).values(ids.map((userId) => ({ userId, organizationId, kind, data })));
}

async function organizationAdminIds(db: Pick<Db, "select">, organizationId: string): Promise<string[]> {
  const rows = await db.select({ id: member.userId }).from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(and(eq(member.organizationId, organizationId), inArray(member.role, managers),
      or(eq(user.banned, false), isNull(user.banned), lt(user.banExpires, new Date()))));
  return rows.map(({ id }) => id);
}

function matchesKind<Kind extends NotificationKind>(notification: NotificationContent, kinds?: readonly Kind[]):
  notification is Extract<NotificationContent, { kind: Kind }> {
  return !kinds || (kinds as readonly NotificationKind[]).includes(notification.kind);
}

export class NotificationService {
  constructor(private readonly db: Db, private readonly authz: AuthzService) {}

  async notifyOrganizationAdmins(
    organizationId: string, notification: NotificationContent, db: Pick<Db, "insert" | "select"> = this.db,
  ): Promise<void> {
    const userIds = await organizationAdminIds(db, organizationId);
    await notify(db, { ...notification, userIds, organizationId });
  }

  private async visible(actor: ActorContext) {
    const account = await this.authz.requireSessionActor(actor);
    const membership = this.db.select({ id: member.id }).from(member).where(and(
      eq(member.userId, account.id), eq(member.organizationId, notifications.organizationId),
      inArray(member.role, managers),
    ));
    // The recipient can see their invitation before they are an organization member.
    return and(eq(notifications.userId, account.id),
      actor.organizationId === undefined ? undefined : eq(notifications.organizationId, actor.organizationId),
      or(isNull(notifications.organizationId), eq(notifications.kind, invitationKind), exists(membership)));
  }

  async list<Kind extends NotificationKind = NotificationKind>(
    actor: ActorContext, input: z.input<typeof paginationSchema>, kinds?: readonly Kind[],
  ) {
    const { cursor, limit } = parseMailInput(paginationSchema, input);
    const after = decodeMailCursor(cursor);
    if (after && !z.uuid().safeParse(after[1]).success) throw new ValidationError("Invalid page cursor");
    const time = sql<Date>`date_trunc('milliseconds', ${notifications.createdAt})`;
    const rows = await this.db.select().from(notifications).where(and(
      await this.visible(actor),
      kinds ? inArray(notifications.kind, kinds) : undefined,
      after ? or(sql`${time} < ${after[0].toISOString()}::timestamptz`,
        and(sql`${time} = ${after[0].toISOString()}::timestamptz`, lt(notifications.id, after[1]))) : undefined,
    )).orderBy(desc(time), desc(notifications.id)).limit(limit + 1);
    const { items, nextCursor } = mailPage(rows, limit, (row) => row.createdAt);
    return {
      items: items.flatMap(({ id, organizationId, createdAt, readAt, kind, data }) => {
        const parsed = notificationContent.safeParse({ kind, data });
        return parsed.success && matchesKind(parsed.data, kinds) ? [{ id, organizationId, createdAt, readAt, ...parsed.data }] : [];
      }),
      nextCursor,
    };
  }

  async unreadCount(actor: ActorContext, kinds?: readonly NotificationKind[]): Promise<number> {
    const [row] = await this.db.select({ count: count() }).from(notifications)
      .where(and(await this.visible(actor), isNull(notifications.readAt), kinds ? inArray(notifications.kind, kinds) : undefined));
    return row?.count ?? 0;
  }

  async markRead(actor: ActorContext, ids: string[]): Promise<void> {
    const visible = await this.visible(actor);
    const input = parseMailInput(notificationIdsSchema, { ids });
    if (input.ids.length) await this.db.update(notifications).set({ readAt: new Date() })
      .where(and(visible, isNull(notifications.readAt), inArray(notifications.id, input.ids)));
  }

  async markAllRead(actor: ActorContext, kinds?: readonly NotificationKind[]): Promise<void> {
    await this.db.update(notifications).set({ readAt: new Date() })
      .where(and(await this.visible(actor), isNull(notifications.readAt), kinds ? inArray(notifications.kind, kinds) : undefined));
  }
}

export async function notifyDeliveryFailure(tx: Transaction, event: typeof outboxEvents.$inferSelect): Promise<void> {
  const type = canonicalEventType(event.eventType);
  const { organizationId, inboxId, metadata } = event;
  const { messageId, attemptId, deliveryEventIds } = metadata;
  if (!inboxId || typeof messageId !== "string" ||
      !["message.bounced", "delivery.failed", "submission.failed"].includes(type)) return;
  const [message] = await tx.select({ subject: messages.subject }).from(messages).where(and(
    eq(messages.id, messageId), eq(messages.inboxId, inboxId),
    eq(messages.organizationId, organizationId), eq(messages.direction, "outbound"),
  ));
  if (!message) return;

  const userIds = await organizationAdminIds(tx, organizationId);
  if (!userIds.length) return;

  const ids = Array.isArray(deliveryEventIds) ? deliveryEventIds.filter((id): id is string => typeof id === "string") : [];
  const submissionEvidence = typeof attemptId === "string"
    ? and(eq(outboundAttempts.id, attemptId), eq(deliveryEvents.providerEventType, "local.submission"))
    : eq(deliveryEvents.providerEventType, "local.retry-abandoned");
  const evidence = await tx.select({ recipient: deliveryEvents.recipientAddress }).from(deliveryEvents)
    .innerJoin(outboundAttempts, eq(outboundAttempts.id, deliveryEvents.outboundAttemptId))
    .where(and(
      eq(outboundAttempts.organizationId, organizationId), eq(outboundAttempts.inboxId, inboxId),
      eq(outboundAttempts.messageId, messageId), eq(deliveryEvents.status, type === "message.bounced" ? "bounced" : "failed"),
      type === "submission.failed" ? submissionEvidence : inArray(deliveryEvents.id, ids),
    ));
  const attempts = tx.select({ id: outboundAttempts.id }).from(outboundAttempts)
    .where(eq(outboundAttempts.messageId, messageId));
  const addresses = !evidence.length && type === "submission.failed" && typeof attemptId !== "string"
    ? await tx.select({ recipient: messageRecipients.email }).from(messageRecipients)
      .where(and(eq(messageRecipients.messageId, messageId), notExists(attempts)))
    : evidence;
  const uniqueAddresses = new Set(addresses.map(({ recipient }) => recipient));
  if (!uniqueAddresses.size) uniqueAddresses.add(typeof metadata.recipient === "string" ? metadata.recipient : null);
  for (const recipient of uniqueAddresses) await notify(tx, {
    userIds, organizationId, kind: failureKind, data: { messageId, inboxId, recipient, subject: message.subject },
  });
}
