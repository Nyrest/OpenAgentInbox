import {
  automations, domains, inboxAccessRules, inboxAliases,
  inboxMembers, inboxes, member, organization, user, type Db,
} from "@openagentinbox/db";
import {
  ConflictError, DomainNotAllowedError, ForbiddenError, inboxPermissionSchema, NotFoundError, ValidationError,
  type ActorContext, type InboxPermission, type Pagination,
} from "@openagentinbox/shared";
import { and, eq, gt, inArray, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { domainRestriction, requireAllowedDomain, type AuthzService } from "./authz";
import type { DomainSetupService } from "./domain-setup";
import { mailAddressSchema } from "./mail-input";
import { queueInboxStorageCleanup } from "./storage-cleanup";

const id = z.string().min(1).max(128);
const email = z.string().trim().toLowerCase().pipe(z.email().max(254));
const localPart = z.string().min(1).max(64)
  .refine((value) => {
    const address = `${value}@example.com`;
    return mailAddressSchema.shape.address.safeParse(address).data === address;
  })
  .toLowerCase();
function inboxAddress(localPart: string, domain: string) {
  const address = `${localPart}@${domain.toLowerCase()}`;
  if (!mailAddressSchema.shape.address.safeParse(address).success) throw new ValidationError("Invalid inbox address");
  return address;
}
const name = z.string().trim().min(1).max(120);
const addressPattern = z.string().trim().toLowerCase().max(255)
  .transform((value) => value.startsWith("*@") ? value.slice(1) : value)
  .refine((value) => email.safeParse(value.startsWith("@") ? `local${value}` : value).success);
const managementRoles = ["owner", "admin"] as const;
type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
const aliasSelection = {
  id: inboxAliases.id, inboxId: inboxAliases.inboxId, domainId: inboxAliases.domainId, email: inboxAliases.email,
  active: inboxAliases.active, createdAt: inboxAliases.createdAt,
};

const inboxSettings = {
  localPart,
  displayName: name.nullable().optional(),
  signature: z.string().max(65_536).nullable().optional(),
  active: z.boolean().optional(),
  isCatchAll: z.boolean().optional(),
};
export const createInboxSchema = z.strictObject({ domainId: id, ...inboxSettings });
export const updateInboxSchema = z.strictObject(inboxSettings).partial().refine((data) => Object.keys(data).length > 0);
export const inboxAliasSchema = z.strictObject({ domainId: id, localPart });
export const updateInboxAliasSchema = inboxAliasSchema.extend({ active: z.boolean() }).partial()
  .refine(data => Object.keys(data).length > 0);
export const inboxMemberSchema = z.strictObject({ userId: id, permission: inboxPermissionSchema });
export const inboxAccessRuleSchema = z.strictObject({
  action: z.enum(["allow", "block"]),
  operation: z.enum(["send", "receive", "reply"]),
  pattern: addressPattern,
});

export function matchesInboxAddress(pattern: string, address: string): boolean {
  const normalized = address.trim().toLowerCase();
  const rule = pattern.trim().toLowerCase().replace(/^\*@/, "@");
  return rule.startsWith("@") ? normalized.slice(normalized.lastIndexOf("@")) === rule : normalized === rule;
}

export function isInboxAddressAllowed(
  rules: readonly Pick<typeof inboxAccessRules.$inferSelect, "action" | "operation" | "pattern">[],
  operation: typeof inboxAccessRules.$inferSelect.operation,
  address: string,
): boolean {
  const relevant = rules.filter((rule) => rule.operation === operation);
  if (relevant.some((rule) => rule.action === "block" && matchesInboxAddress(rule.pattern, address))) return false;
  const allowed = relevant.filter((rule) => rule.action === "allow");
  return allowed.length === 0 || allowed.some((rule) => matchesInboxAddress(rule.pattern, address));
}

/** Use with inboxes in scope and a caller-checked resource scope. */
export function visibleInboxPredicate(actor: ActorContext, organizationId?: string, permission: InboxPermission = "read"): SQL {
  if ((organizationId && actor.organizationId && organizationId !== actor.organizationId)
    || (actor.credential === "apiKey" && !actor.organizationId)
    || (!actor.userId && actor.credential !== "apiKey")
    || (actor.inboxIds && actor.inboxIds.length === 0)) return sql`false`;

  const assignedOrganization = organizationId ?? actor.organizationId;
  const organizationAccess = actor.userId ? sql`exists (
    select 1 from ${member} inner join ${user} on ${member.userId} = ${user.id}
    where ${member.organizationId} = ${inboxes.organizationId} and ${member.userId} = ${actor.userId}
      and (not coalesce(${user.banned}, false) or ${user.banExpires} <= now())
      and (${member.role} in ('owner', 'admin') or (
        (${member.role} = 'member' or (${member.role} = 'viewer' and ${permission} = 'read')) and exists (
          select 1 from ${inboxMembers} where ${inboxMembers.inboxId} = ${inboxes.id}
            and ${inboxMembers.userId} = ${actor.userId}
            and (${permission} = 'read' or ${inboxMembers.permission} = 'manage'
              or (${permission} = 'send' and ${inboxMembers.permission} = 'send'))
        )
      ))
  )` : sql`true`;
  return sql`${and(
    organizationAccess,
    assignedOrganization ? eq(inboxes.organizationId, assignedOrganization) : undefined,
    domainRestriction(actor, inboxes.domainId),
    actor.inboxIds ? inArray(inboxes.id, actor.inboxIds) : undefined,
  )}`;
}

function parseInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new ValidationError("Invalid inbox settings");
  return result.data;
}

export class InboxService {
  constructor(
    private readonly db: Db,
    private readonly authz: AuthzService,
    private readonly domainSetup?: Pick<DomainSetupService, "syncCloudflareAddresses">,
  ) {}

  list(actor: ActorContext, organizationId?: string) {
    this.authz.requireScope(actor, "inboxes:read");
    return this.db.select().from(inboxes).where(visibleInboxPredicate(actor, organizationId))
      .orderBy(inboxes.email, inboxes.id);
  }

  async listPage(actor: ActorContext, { organizationId, cursor, limit }: Pagination & { organizationId?: string }) {
    this.authz.requireScope(actor, "inboxes:read");
    const visible = visibleInboxPredicate(actor, organizationId);
    let after: SQL | undefined;
    if (cursor) {
      const [record] = await this.db.select({ email: inboxes.email, id: inboxes.id }).from(inboxes)
        .where(and(visible, eq(inboxes.id, cursor)));
      if (!record) throw new ValidationError("Invalid inbox page cursor");
      after = or(gt(inboxes.email, record.email), and(eq(inboxes.email, record.email), gt(inboxes.id, record.id)));
    }
    const rows = await this.db.select().from(inboxes).where(and(visible, after))
      .orderBy(inboxes.email, inboxes.id).limit(limit + 1);
    const items = rows.slice(0, limit);
    return { items, nextCursor: rows.length > limit ? items.at(-1)!.id : null };
  }

  async get(actor: ActorContext, inboxId: string) {
    const { organizationId } = await this.authz.requireInbox(actor, inboxId, "read");
    const [inbox] = await this.db.select().from(inboxes).where(and(eq(inboxes.id, inboxId), eq(inboxes.organizationId, organizationId)));
    if (!inbox) throw new NotFoundError();
    return inbox;
  }

  async create(actor: ActorContext, organizationId: string, input: z.input<typeof createInboxSchema>) {
    const { localPart, domainId, ...settings } = parseInput(createInboxSchema, input);
    await this.authz.requireOrganization(actor, organizationId, managementRoles, "inboxes:manage");
    const inbox = await this.db.transaction(async (tx) => {
      await this.lockOrganization(tx, organizationId);
      await this.authz.requireOrganization(actor, organizationId, managementRoles, "inboxes:manage", tx);
      const domain = await this.requireVerifiedDomain(tx, actor, organizationId, domainId);
      const email = inboxAddress(localPart, domain.name);
      await this.reserveEmail(tx, email);
      if (settings.isCatchAll) await this.clearCatchAll(tx, actor, organizationId, domainId);
      const [inbox] = await tx.insert(inboxes).values({ organizationId, domainId, email, ...settings })
        .onConflictDoNothing().returning();
      if (!inbox) throw new ConflictError("Email address is already assigned");
      return inbox;
    });
    if (inbox.active || inbox.isCatchAll) await this.domainSetup?.syncCloudflareAddresses(organizationId, domainId, inbox.isCatchAll);
    return inbox;
  }

  async update(actor: ActorContext, inboxId: string, input: z.input<typeof updateInboxSchema>) {
    const { localPart, ...settings } = parseInput(updateInboxSchema, input);
    const { updated, affected, refreshReady } = await this.withInbox(actor, inboxId, async (tx, current) => {
      const domain = await this.requireVerifiedDomain(tx, actor, current.organizationId, current.domainId);
      const email = localPart === undefined ? current.email : inboxAddress(localPart, domain.name);
      if (email !== current.email) await this.reserveEmail(tx, email);
      if (settings.active !== undefined && settings.active !== current.active) {
        await this.requireAliasAccess(tx, actor, current);
      }
      if (settings.isCatchAll) await this.clearCatchAll(tx, actor, current.organizationId, current.domainId, inboxId);
      const [updated] = await tx.update(inboxes).set({ ...settings, email, updatedAt: new Date() })
        .where(and(eq(inboxes.organizationId, current.organizationId), eq(inboxes.id, inboxId))).returning();
      if (!updated) throw new NotFoundError();
      const refreshReady = current.isCatchAll !== updated.isCatchAll || (updated.isCatchAll && current.active !== updated.active);
      const affected = current.active !== updated.active ? await this.routingDomains(tx, current) : new Set<string>();
      if (current.email !== email || refreshReady) affected.add(updated.domainId);
      return { updated, affected, refreshReady };
    });
    await Promise.all([...affected].map(domainId =>
      this.domainSetup?.syncCloudflareAddresses(updated.organizationId, domainId, refreshReady && domainId === updated.domainId)));
    return updated;
  }

  async remove(actor: ActorContext, inboxId: string): Promise<void> {
    const { inbox, affected } = await this.withInbox(actor, inboxId, async (tx, inbox) => {
      await this.requireAliasAccess(tx, actor, inbox);
      const affected = await this.routingDomains(tx, inbox);
      await queueInboxStorageCleanup(tx, inbox.organizationId, inboxId);
      const scoped = and(eq(automations.organizationId, inbox.organizationId), sql`${inboxId} = any(${automations.inboxIds})`);
      await tx.delete(automations).where(and(scoped, sql`cardinality(${automations.inboxIds}) = 1`));
      await tx.update(automations).set({
        inboxIds: sql`array_remove(${automations.inboxIds}, ${inboxId})`, updatedAt: new Date(), revision: sql`${automations.revision} + 1`,
      }).where(scoped);
      await compactPositions(tx, inbox.organizationId);
      await tx.delete(inboxes).where(eq(inboxes.id, inboxId));
      return { inbox, affected };
    });
    await Promise.all([...affected].map(domainId =>
      this.domainSetup?.syncCloudflareAddresses(inbox.organizationId, domainId, inbox.isCatchAll && domainId === inbox.domainId)));
  }

  async listAliases(actor: ActorContext, inboxId: string) {
    const { organizationId } = await this.authz.requireInbox(actor, inboxId, "read");
    return this.db.select(aliasSelection).from(inboxAliases)
      .where(and(eq(inboxAliases.organizationId, organizationId), eq(inboxAliases.inboxId, inboxId),
        domainRestriction(actor, inboxAliases.domainId)))
      .orderBy(inboxAliases.email);
  }

  async addAlias(actor: ActorContext, inboxId: string, input: z.input<typeof inboxAliasSchema>) {
    const { domainId, localPart } = parseInput(inboxAliasSchema, input);
    const { alias, organizationId } = await this.withInbox(actor, inboxId, async (tx, { organizationId }) => {
      const domain = await this.requireVerifiedDomain(tx, actor, organizationId, domainId);
      const email = inboxAddress(localPart, domain.name);
      await this.reserveEmail(tx, email);
      const [alias] = await tx.insert(inboxAliases).values({ organizationId, inboxId, domainId, email })
        .onConflictDoNothing().returning(aliasSelection);
      if (!alias) throw new ConflictError("Email address is already assigned");
      return { alias, organizationId };
    });
    await this.domainSetup?.syncCloudflareAddresses(organizationId, domainId);
    return alias;
  }

  async updateAlias(actor: ActorContext, inboxId: string, aliasId: string, input: z.input<typeof updateInboxAliasSchema>) {
    const changes = parseInput(updateInboxAliasSchema, input);
    const { alias, previous, organizationId } = await this.withInbox(actor, inboxId, async (tx, { organizationId }) => {
      const scope = and(eq(inboxAliases.organizationId, organizationId), eq(inboxAliases.inboxId, inboxId),
        eq(inboxAliases.id, aliasId), domainRestriction(actor, inboxAliases.domainId));
      const [previous] = await tx.select(aliasSelection).from(inboxAliases).where(scope).for("update");
      if (!previous) throw new NotFoundError();
      const domainId = changes.domainId ?? previous.domainId;
      const domain = await this.requireVerifiedDomain(tx, actor, organizationId, domainId);
      const email = inboxAddress(changes.localPart ?? previous.email.slice(0, previous.email.lastIndexOf("@")), domain.name);
      if (email !== previous.email) await this.reserveEmail(tx, email);
      const [alias] = await tx.update(inboxAliases).set({ domainId, email, active: changes.active })
        .where(scope).returning(aliasSelection);
      if (!alias) throw new NotFoundError();
      return { alias, previous, organizationId };
    });
    await this.domainSetup?.syncCloudflareAddresses(organizationId, alias.domainId);
    if (previous.domainId !== alias.domainId) await this.domainSetup?.syncCloudflareAddresses(organizationId, previous.domainId);
    return alias;
  }

  async removeAlias(actor: ActorContext, inboxId: string, aliasId: string): Promise<void> {
    const alias = await this.withInbox(actor, inboxId, async (tx, { organizationId }) => {
      const removed = await tx.delete(inboxAliases)
        .where(and(eq(inboxAliases.organizationId, organizationId), eq(inboxAliases.inboxId, inboxId),
          eq(inboxAliases.id, aliasId), domainRestriction(actor, inboxAliases.domainId)))
        .returning();
      if (!removed[0]) throw new NotFoundError();
      return removed[0];
    });
    await this.domainSetup?.syncCloudflareAddresses(alias.organizationId, alias.domainId);
  }

  async listMembers(actor: ActorContext, inboxId: string) {
    await this.authz.requireInbox(actor, inboxId, "manage");
    return this.db.select({
      id: inboxMembers.id, userId: inboxMembers.userId, name: user.name, permission: inboxMembers.permission,
    }).from(inboxMembers).innerJoin(user, eq(user.id, inboxMembers.userId))
      .where(eq(inboxMembers.inboxId, inboxId)).orderBy(user.name, user.id);
  }

  async setMember(actor: ActorContext, inboxId: string, input: z.input<typeof inboxMemberSchema>) {
    const settings = parseInput(inboxMemberSchema, input);
    return this.withInbox(actor, inboxId, async (tx, { organizationId }) => {
      const [membership] = await tx.select({ role: member.role }).from(member)
        .where(and(eq(member.organizationId, organizationId), eq(member.userId, settings.userId)));
      if (!membership) throw new NotFoundError();
      if (membership.role === "viewer" && settings.permission !== "read") throw new ForbiddenError();
      const [inboxMember] = await tx.insert(inboxMembers).values({ inboxId, ...settings }).onConflictDoUpdate({
        target: [inboxMembers.inboxId, inboxMembers.userId], set: { permission: settings.permission },
      }).returning();
      if (!inboxMember) throw new NotFoundError();
      return inboxMember;
    });
  }

  async removeMember(actor: ActorContext, inboxId: string, userId: string): Promise<void> {
    await this.withInbox(actor, inboxId, async (tx) => {
      const removed = await tx.delete(inboxMembers)
        .where(and(eq(inboxMembers.inboxId, inboxId), eq(inboxMembers.userId, userId))).returning();
      if (!removed.length) throw new NotFoundError();
    });
  }

  async listAccessRules(actor: ActorContext, inboxId: string) {
    await this.authz.requireInbox(actor, inboxId, "manage");
    return this.db.select().from(inboxAccessRules).where(eq(inboxAccessRules.inboxId, inboxId))
      .orderBy(inboxAccessRules.createdAt, inboxAccessRules.id);
  }

  async addAccessRule(actor: ActorContext, inboxId: string, input: z.input<typeof inboxAccessRuleSchema>) {
    const settings = parseInput(inboxAccessRuleSchema, input);
    return this.withInbox(actor, inboxId, async (tx) => {
      const [rule] = await tx.insert(inboxAccessRules).values({ inboxId, ...settings }).onConflictDoNothing().returning();
      if (!rule) throw new ConflictError("Access rule already exists");
      return rule;
    });
  }

  async removeAccessRule(actor: ActorContext, inboxId: string, ruleId: string): Promise<void> {
    await this.withInbox(actor, inboxId, async (tx) => {
      const removed = await tx.delete(inboxAccessRules)
        .where(and(eq(inboxAccessRules.inboxId, inboxId), eq(inboxAccessRules.id, ruleId))).returning();
      if (!removed.length) throw new NotFoundError();
    });
  }

  private async lockOrganization(tx: Transaction, organizationId: string) {
    const [existing] = await tx.select({ id: organization.id }).from(organization)
      .where(eq(organization.id, organizationId)).for("update");
    if (!existing) throw new ForbiddenError();
  }

  private async withInbox<T>(
    actor: ActorContext, inboxId: string,
    apply: (tx: Transaction, inbox: typeof inboxes.$inferSelect) => Promise<T>,
  ): Promise<T> {
    const { organizationId } = await this.authz.requireInbox(actor, inboxId, "manage");
    return this.db.transaction(async (tx) => {
      await this.lockOrganization(tx, organizationId);
      await this.authz.requireInbox(actor, inboxId, "manage", "inboxes:manage", tx);
      const [inbox] = await tx.select().from(inboxes).where(and(eq(inboxes.organizationId, organizationId), eq(inboxes.id, inboxId)))
        .for("update");
      if (!inbox) throw new NotFoundError();
      return apply(tx, inbox);
    });
  }

  private async reserveEmail(tx: Transaction, address: string) {
    // Serialize the global address check across both address tables.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`address:${address}`}, 0))`);
    const { rows } = await tx.execute<{ taken: boolean }>(sql`select (
      exists(select 1 from ${inboxes} where lower(${inboxes.email}) = ${address})
      or exists(select 1 from ${inboxAliases} where lower(${inboxAliases.email}) = ${address})
    ) as taken`);
    if (rows[0]?.taken) throw new ConflictError("Email address is already assigned");
  }

  private async requireVerifiedDomain(tx: Transaction, actor: ActorContext, organizationId: string, domainId: string) {
    requireAllowedDomain(actor, domainId);
    const [domain] = await tx.select({ name: domains.name }).from(domains).where(and(
      eq(domains.id, domainId), eq(domains.organizationId, organizationId), eq(domains.status, "verified"),
    )).for("share");
    if (!domain && actor.credential === "apiKey") throw new DomainNotAllowedError();
    if (!domain) throw new ValidationError("Select a verified domain");
    return domain;
  }

  private async routingDomains(tx: Transaction, inbox: typeof inboxes.$inferSelect) {
    const aliases = await tx.selectDistinct({ domainId: inboxAliases.domainId }).from(inboxAliases).where(and(
      eq(inboxAliases.organizationId, inbox.organizationId), eq(inboxAliases.inboxId, inbox.id), eq(inboxAliases.active, true),
    ));
    return new Set([inbox.domainId, ...aliases.map(alias => alias.domainId)]);
  }

  // Deletion cascades to aliases and changing active status changes routing for them.
  private async requireAliasAccess(tx: Transaction, actor: ActorContext, inbox: typeof inboxes.$inferSelect) {
    if (!actor.domainIds) return;
    const [outside] = await tx.select({ id: inboxAliases.id }).from(inboxAliases).where(and(
      eq(inboxAliases.organizationId, inbox.organizationId), eq(inboxAliases.inboxId, inbox.id),
      notInArray(inboxAliases.domainId, actor.domainIds),
    )).limit(1);
    if (outside) throw new DomainNotAllowedError();
  }

  private async clearCatchAll(tx: Transaction, actor: ActorContext, organizationId: string, domainId: string, inboxId?: string) {
    const current = and(
      eq(inboxes.organizationId, organizationId), eq(inboxes.domainId, domainId), eq(inboxes.isCatchAll, true),
      inboxId === undefined ? undefined : ne(inboxes.id, inboxId),
    );
    if (actor.inboxIds) {
      const [outside] = await tx.select({ id: inboxes.id }).from(inboxes)
        .where(and(current, notInArray(inboxes.id, actor.inboxIds)));
      if (outside) throw new ForbiddenError();
    }
    await tx.update(inboxes).set({ isCatchAll: false, updatedAt: new Date() }).where(current);
  }
}

export async function compactPositions(tx: Transaction, org: string) {
  const rows = await tx.select({ id: automations.id, position: automations.position }).from(automations)
    .where(eq(automations.organizationId, org)).orderBy(automations.position);
  for (const [position, row] of rows.entries()) {
    if (position !== row.position) await tx.update(automations).set({ position }).where(and(eq(automations.organizationId, org), eq(automations.id, row.id)));
  }
}
