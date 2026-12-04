import {
  domains, inboxAccessRules, inboxAliases, inboxAutomationRules,
  inboxMembers, inboxes, labels, member, organization, providerConnections, user, type Db,
} from "@openagentinbox/db";
import {
  ConflictError, ForbiddenError, inboxPermissionSchema, NotFoundError, ValidationError, type ActorContext, type InboxPermission,
  type Pagination,
} from "@openagentinbox/shared";
import { and, eq, gt, inArray, ne, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { AuthzService } from "./authz";
import { queueInboxStorageCleanup } from "./storage-cleanup";

const id = z.string().min(1).max(128);
const email = z.string().trim().toLowerCase().pipe(z.email().max(254));
const name = z.string().trim().min(1).max(120);
const addressPattern = z.string().trim().toLowerCase().max(255)
  .transform((value) => value.startsWith("*@") ? value.slice(1) : value)
  .refine((value) => email.safeParse(value.startsWith("@") ? `local${value}` : value).success);
const managementRoles = ["owner", "admin"] as const;
type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
const aliasSelection = {
  id: inboxAliases.id, inboxId: inboxAliases.inboxId, email: inboxAliases.email,
  active: inboxAliases.active, createdAt: inboxAliases.createdAt,
};

export const createInboxSchema = z.strictObject({
  email,
  displayName: name.nullable().optional(),
  signature: z.string().max(65_536).nullable().optional(),
  domainId: id.nullable().optional(),
  inboundProviderId: id.nullable().optional(),
  outboundProviderId: id.nullable().optional(),
  active: z.boolean().optional(),
  isCatchAll: z.boolean().optional(),
});
export const updateInboxSchema = createInboxSchema.partial().refine((data) => Object.keys(data).length > 0);
export const inboxAliasSchema = z.strictObject({ email, active: z.boolean().optional() });
export const inboxMemberSchema = z.strictObject({ userId: id, permission: inboxPermissionSchema });
export const inboxAccessRuleSchema = z.strictObject({
  action: z.enum(["allow", "block"]),
  operation: z.enum(["send", "receive", "reply"]),
  pattern: addressPattern,
});

const automationBase = {
  name,
  enabled: z.boolean().optional(),
  conditions: z.strictObject({
    from: addressPattern.optional(),
    recipient: addressPattern.optional(),
    subjectContains: z.string().trim().min(1).max(200).optional(),
  }).optional(),
};
export const inboxAutomationRuleSchema = z.discriminatedUnion("action", [
  z.strictObject({
    ...automationBase, action: z.literal("forward"), options: z.strictObject({ to: email }),
  }),
  z.strictObject({
    ...automationBase, action: z.literal("reply"),
    options: z.strictObject({ subject: z.string().trim().min(1).max(998).optional(), text: z.string().min(1).max(65_536) }),
  }),
  z.strictObject({
    ...automationBase, action: z.literal("label"), options: z.strictObject({ labelId: id }),
  }),
  z.strictObject({
    ...automationBase, action: z.literal("filter"),
    options: z.strictObject({ read: z.boolean().optional(), archive: z.boolean().optional() })
      .refine(({ read, archive }) => read !== undefined || archive !== undefined),
  }),
]);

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
    actor.inboxIds ? inArray(inboxes.id, actor.inboxIds) : undefined,
  )}`;
}

function parseInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new ValidationError("Invalid inbox settings");
  return result.data;
}

function automationView(row: typeof inboxAutomationRules.$inferSelect) {
  const { id, inboxId, createdAt, updatedAt, ...settings } = row;
  return { id, inboxId, createdAt, updatedAt, ...inboxAutomationRuleSchema.parse(settings) };
}

export class InboxService {
  constructor(private readonly db: Db, private readonly authz: AuthzService) {}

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
    const settings = parseInput(createInboxSchema, input);
    await this.authz.requireOrganization(actor, organizationId, managementRoles, "inboxes:manage");
    return this.db.transaction(async (tx) => {
      await this.lockOrganization(tx, organizationId);
      await this.authz.requireOrganization(actor, organizationId, managementRoles, "inboxes:manage", tx);
      await this.applyDomainDefaults(tx, organizationId, settings);
      await this.validateAddress(tx, organizationId, settings.email, settings.domainId);
      await this.validateAssignments(tx, organizationId, settings);
      await this.reserveEmail(tx, organizationId, settings.email);
      if (settings.isCatchAll === true) {
        await tx.update(inboxes).set({ isCatchAll: false, updatedAt: new Date() }).where(and(
          eq(inboxes.organizationId, organizationId),
          eq(inboxes.isCatchAll, true),
        ));
      }
      const [inbox] = await tx.insert(inboxes).values({ organizationId, ...settings }).onConflictDoNothing().returning();
      if (!inbox) throw new ConflictError("Email address is already assigned");
      return inbox;
    });
  }

  async update(actor: ActorContext, inboxId: string, input: z.input<typeof updateInboxSchema>) {
    const settings = parseInput(updateInboxSchema, input);
    return this.withInbox(actor, inboxId, async (tx, current) => {
      const changesEmail = settings.email !== undefined && settings.email !== current.email;
      if (changesEmail || settings.domainId !== undefined) {
        await this.validateAddress(tx, current.organizationId, settings.email ?? current.email,
          settings.domainId === undefined ? current.domainId : settings.domainId);
      }
      await this.validateAssignments(tx, current.organizationId, {
        inboundProviderId: settings.inboundProviderId === undefined && settings.active === true
          ? current.inboundProviderId : settings.inboundProviderId,
        outboundProviderId: settings.outboundProviderId, active: settings.active ?? current.active,
      }, inboxId);
      if (changesEmail && settings.email) await this.reserveEmail(tx, current.organizationId, settings.email);
      if (settings.isCatchAll === true) {
        await tx.update(inboxes).set({ isCatchAll: false, updatedAt: new Date() }).where(and(
          eq(inboxes.organizationId, current.organizationId),
          eq(inboxes.isCatchAll, true),
          ne(inboxes.id, inboxId),
        ));
      }
      const [updated] = await tx.update(inboxes).set({ ...settings, updatedAt: new Date() })
        .where(eq(inboxes.id, inboxId)).returning();
      if (!updated) throw new NotFoundError();
      return updated;
    });
  }

  async remove(actor: ActorContext, inboxId: string): Promise<void> {
    await this.withInbox(actor, inboxId, async (tx, inbox) => {
      await queueInboxStorageCleanup(tx, inbox.organizationId, inboxId);
      await tx.delete(inboxes).where(eq(inboxes.id, inboxId));
    });
  }

  async listAliases(actor: ActorContext, inboxId: string) {
    await this.authz.requireInbox(actor, inboxId, "read");
    return this.db.select(aliasSelection).from(inboxAliases).where(eq(inboxAliases.inboxId, inboxId)).orderBy(inboxAliases.email);
  }

  async addAlias(actor: ActorContext, inboxId: string, input: z.input<typeof inboxAliasSchema>) {
    const settings = parseInput(inboxAliasSchema, input);
    return this.withInbox(actor, inboxId, async (tx, { organizationId }) => {
      await this.validateAddress(tx, organizationId, settings.email);
      await this.reserveEmail(tx, organizationId, settings.email);
      const [alias] = await tx.insert(inboxAliases).values({ organizationId, inboxId, ...settings })
        .onConflictDoNothing().returning(aliasSelection);
      if (!alias) throw new ConflictError("Email address is already assigned");
      return alias;
    });
  }

  async removeAlias(actor: ActorContext, inboxId: string, aliasId: string): Promise<void> {
    await this.withInbox(actor, inboxId, async (tx) => {
      const removed = await tx.delete(inboxAliases)
        .where(and(eq(inboxAliases.inboxId, inboxId), eq(inboxAliases.id, aliasId))).returning();
      if (!removed.length) throw new NotFoundError();
    });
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

  async listAutomationRules(actor: ActorContext, inboxId: string) {
    await this.authz.requireInbox(actor, inboxId, "manage");
    const rules = await this.db.select().from(inboxAutomationRules).where(eq(inboxAutomationRules.inboxId, inboxId))
      .orderBy(inboxAutomationRules.createdAt, inboxAutomationRules.id);
    return rules.map(automationView);
  }

  async addAutomationRule(actor: ActorContext, inboxId: string, input: z.input<typeof inboxAutomationRuleSchema>) {
    const settings = parseInput(inboxAutomationRuleSchema, input);
    return this.withInbox(actor, inboxId, async (tx) => {
      await this.validateAutomationLabel(tx, inboxId, settings);
      const [rule] = await tx.insert(inboxAutomationRules).values({ inboxId, ...settings }).returning();
      if (!rule) throw new NotFoundError();
      return automationView(rule);
    });
  }

  async updateAutomationRule(actor: ActorContext, inboxId: string, ruleId: string, input: z.input<typeof inboxAutomationRuleSchema>) {
    const settings = parseInput(inboxAutomationRuleSchema, input);
    return this.withInbox(actor, inboxId, async (tx) => {
      await this.validateAutomationLabel(tx, inboxId, settings);
      const [rule] = await tx.update(inboxAutomationRules).set({ ...settings, conditions: settings.conditions ?? {}, updatedAt: new Date() })
        .where(and(eq(inboxAutomationRules.inboxId, inboxId), eq(inboxAutomationRules.id, ruleId))).returning();
      if (!rule) throw new NotFoundError();
      return automationView(rule);
    });
  }

  async removeAutomationRule(actor: ActorContext, inboxId: string, ruleId: string): Promise<void> {
    await this.withInbox(actor, inboxId, async (tx) => {
      const removed = await tx.delete(inboxAutomationRules)
        .where(and(eq(inboxAutomationRules.inboxId, inboxId), eq(inboxAutomationRules.id, ruleId))).returning();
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

  private async reserveEmail(tx: Transaction, organizationId: string, address: string) {
    const [existing] = await tx.select({ id: inboxes.id }).from(inboxes).where(and(
      eq(inboxes.organizationId, organizationId), eq(sql`lower(${inboxes.email})`, address),
    ));
    const [alias] = await tx.select({ id: inboxAliases.id }).from(inboxAliases).where(and(
      eq(inboxAliases.organizationId, organizationId), eq(sql`lower(${inboxAliases.email})`, address),
    ));
    if (existing || alias) throw new ConflictError("Email address is already assigned");
  }

  /**
   * A new address on a workspace domain uses the services linked to that domain unless the caller chose others.
   * Polling mailboxes are skipped because one mailbox can only feed one inbox.
   */
  private async applyDomainDefaults(tx: Transaction, organizationId: string, settings: z.output<typeof createInboxSchema>) {
    if (settings.inboundProviderId !== undefined && settings.outboundProviderId !== undefined && settings.domainId !== undefined) return;
    const domainName = settings.email.slice(settings.email.lastIndexOf("@") + 1).toLowerCase();
    const [domain] = await tx.select().from(domains)
      .where(and(eq(domains.organizationId, organizationId), eq(sql`lower(${domains.name})`, domainName)));
    if (!domain) return;
    if (settings.domainId === undefined && domain.status === "verified") settings.domainId = domain.id;
    const linked = async (providerId: string | null, direction: "inbound" | "outbound") => {
      if (!providerId) return undefined;
      const [provider] = await tx.select({ driver: providerConnections.driver }).from(providerConnections).where(and(
        eq(providerConnections.id, providerId), eq(providerConnections.organizationId, organizationId),
        eq(providerConnections.direction, direction), eq(providerConnections.enabled, true),
      ));
      return provider && !(direction === "inbound" && (provider.driver === "imap" || provider.driver === "pop3")) ? providerId : undefined;
    };
    if (settings.inboundProviderId === undefined) settings.inboundProviderId = await linked(domain.inboundProviderId, "inbound");
    if (settings.outboundProviderId === undefined) settings.outboundProviderId = await linked(domain.outboundProviderId, "outbound");
  }

  private async validateAddress(tx: Transaction, organizationId: string, address: string, domainId?: string | null) {
    const domainName = address.slice(address.lastIndexOf("@") + 1);
    if (domainId) {
      const [domain] = await tx.select({ name: domains.name, status: domains.status }).from(domains)
        .where(and(eq(domains.id, domainId), eq(domains.organizationId, organizationId)));
      if (!domain) throw new NotFoundError();
      if (domain.status !== "verified" || domainName !== domain.name) {
        throw new ValidationError("Select a verified domain matching the email address");
      }
      return;
    }
    const [foreignDomain] = await tx.select({ id: domains.id }).from(domains).where(and(
      eq(sql`lower(${domains.name})`, domainName), eq(domains.status, "verified"), ne(domains.organizationId, organizationId),
    ));
    if (foreignDomain) throw new ForbiddenError();
  }

  private async validateAssignments(
    tx: Transaction, organizationId: string,
    settings: Pick<z.output<typeof createInboxSchema>, "inboundProviderId" | "outboundProviderId" | "active">,
    inboxId?: string,
  ) {
    const assignments = { inbound: settings.inboundProviderId, outbound: settings.outboundProviderId } as const;
    for (const [direction, providerId] of Object.entries(assignments) as ["inbound" | "outbound", string | null | undefined][]) {
      if (!providerId) continue;
      const [provider] = await tx.select({ driver: providerConnections.driver }).from(providerConnections)
        .where(and(eq(providerConnections.id, providerId), eq(providerConnections.organizationId, organizationId),
          eq(providerConnections.direction, direction)));
      if (!provider) throw new NotFoundError();
      if (direction === "inbound" && settings.active !== false && (provider.driver === "imap" || provider.driver === "pop3")) {
        const [existing] = await tx.select({ id: inboxes.id }).from(inboxes).where(and(
          eq(inboxes.organizationId, organizationId), eq(inboxes.inboundProviderId, providerId), eq(inboxes.active, true),
          inboxId === undefined ? undefined : ne(inboxes.id, inboxId),
        )).limit(1);
        if (existing) throw new ConflictError("Polling connection is already assigned to an active inbox");
      }
    }
  }

  private async validateAutomationLabel(tx: Transaction, inboxId: string, settings: z.output<typeof inboxAutomationRuleSchema>) {
    if (settings.action !== "label") return;
    const [label] = await tx.select({ id: labels.id }).from(labels)
      .where(and(eq(labels.id, settings.options.labelId), eq(labels.inboxId, inboxId)));
    if (!label) throw new NotFoundError();
  }
}
