import { createHmac, timingSafeEqual } from "node:crypto";
import {
  account, deliveryEvents, domains, inboxes, inboxMembers, invitation, member, organization, providerConnections, session, user,
  type Db,
} from "@openagentinbox/db";
import {
  ConflictError, ForbiddenError, NotFoundError, UnauthorizedError, ValidationError,
  orgRoleSchema, type ActorContext, type OrgRole,
} from "@openagentinbox/shared";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { AuthzService } from "./authz";
import { notify } from "./notification-service";
import { queueInboxStorageCleanup } from "./storage-cleanup";

const organizationFields = {
  id: organization.id,
  name: organization.name,
  slug: organization.slug,
  logo: organization.logo,
  createdAt: organization.createdAt,
};
const invitationRoles = ["admin", "member", "viewer"] as const;
const managementRoles: readonly OrgRole[] = ["owner", "admin"];
const invitationLifetime = 48 * 60 * 60 * 1000;
type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

export function organizationInvitationToken(invitationId: string, secret: string): string {
  const signature = createHmac("sha256", secret).update(`organization-invitation:${invitationId}`).digest("base64url");
  return `${invitationId}.${signature}`;
}

function invitationIdFromToken(token: string, secret: string): string {
  const match = /^([a-z0-9-]{1,128})\.[a-zA-Z0-9_-]{43}$/.exec(token);
  if (!match || !timingSafeEqual(Buffer.from(token), Buffer.from(organizationInvitationToken(match[1]!, secret)))) {
    throw new NotFoundError();
  }
  return match[1]!;
}

function pendingInvitation(invitationId: string) {
  return and(eq(invitation.id, invitationId), eq(invitation.status, "pending"), gt(invitation.expiresAt, new Date()));
}

export const createOrganizationSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  slug: z.string().trim().max(63).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
});
export const updateOrganizationSchema = createOrganizationSchema.partial().refine(
  (input) => input.name !== undefined || input.slug !== undefined,
);
export const organizationRoleChangeSchema = orgRoleSchema;
export const createInvitationSchema = z.strictObject({
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
  role: z.enum(invitationRoles),
});

export class InvitationConflictError extends ConflictError {
  constructor(readonly reason: "already_member" | "invitation_exists") {
    super(reason === "already_member" ? "User is already a member" : "An active invitation already exists");
  }
}

function parseInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid organization input");
  return parsed.data;
}

function sessionUserId(actor: ActorContext): string {
  if (actor.credential !== "session" || !actor.userId) throw new UnauthorizedError();
  return actor.userId;
}

function assertCanManageRole(actorRole: OrgRole, currentRole: string, nextRole?: OrgRole) {
  if (actorRole === "owner") return;
  if (currentRole === "owner" || currentRole === "admin" || nextRole === "owner" || nextRole === "admin") {
    throw new ForbiddenError();
  }
}

function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if ("code" in error && error.code === "23505") return true;
  return "cause" in error && error.cause !== error && isUniqueViolation(error.cause);
}

export class OrganizationService {
  constructor(private readonly db: Db, private readonly authz: AuthzService) {}

  async list(actor: ActorContext) {
    const account = await this.authz.requireSessionActor(actor);
    return this.db.select({ ...organizationFields, role: member.role }).from(member)
      .innerJoin(organization, eq(organization.id, member.organizationId))
      .where(eq(member.userId, account.id)).orderBy(organization.name, organization.id);
  }

  async create(actor: ActorContext, input: z.input<typeof createOrganizationSchema>) {
    const settings = parseInput(createOrganizationSchema, input);
    return this.db.transaction(async (tx) => {
      const account = await this.authz.requireSessionActor(actor, tx);
      const [created] = await tx.insert(organization)
        .values({ id: crypto.randomUUID(), ...settings, createdAt: new Date() })
        .onConflictDoNothing({ target: organization.slug }).returning(organizationFields);
      if (!created) throw new ConflictError("Organization slug is already in use");
      await tx.insert(member).values({
        id: crypto.randomUUID(), organizationId: created.id, userId: account.id, role: "owner", createdAt: new Date(),
      });
      return created;
    });
  }

  async get(actor: ActorContext, organizationId: string) {
    sessionUserId(actor);
    await this.authz.requireOrganization(actor, organizationId);
    const [existing] = await this.db.select(organizationFields).from(organization)
      .where(eq(organization.id, organizationId));
    if (!existing) throw new NotFoundError();
    return existing;
  }

  async update(actor: ActorContext, organizationId: string, input: z.input<typeof updateOrganizationSchema>) {
    const settings = parseInput(updateOrganizationSchema, input);
    try {
      return await this.withLockedOrganization(actor, organizationId, managementRoles, async (tx) => {
        const [updated] = await tx.update(organization).set(settings)
          .where(eq(organization.id, organizationId)).returning(organizationFields);
        if (!updated) throw new NotFoundError();
        return updated;
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictError("Organization slug is already in use");
      throw error;
    }
  }

  async remove(actor: ActorContext, organizationId: string): Promise<void> {
    await this.withLockedOrganization(actor, organizationId, ["owner"], async (tx) => {
      await queueInboxStorageCleanup(tx, organizationId);
      await tx.delete(inboxes).where(eq(inboxes.organizationId, organizationId));
      await tx.delete(domains).where(eq(domains.organizationId, organizationId));
      const providerScope = eq(providerConnections.organizationId, organizationId);
      const providers = tx.select({ id: providerConnections.id }).from(providerConnections).where(providerScope);
      // Wait for in-flight provider references before clearing unmatched delivery events.
      await tx.select({ id: providerConnections.id }).from(providerConnections).where(providerScope)
        .orderBy(providerConnections.id).for("update");
      await tx.delete(deliveryEvents).where(inArray(deliveryEvents.providerConnectionId, providers));
      await tx.delete(organization).where(eq(organization.id, organizationId));
    });
  }

  async listMembers(actor: ActorContext, organizationId: string) {
    sessionUserId(actor);
    await this.authz.requireOrganization(actor, organizationId);
    return this.db.select({
      id: member.id, userId: member.userId, role: member.role, createdAt: member.createdAt, name: user.name,
    }).from(member).innerJoin(user, eq(user.id, member.userId))
      .where(eq(member.organizationId, organizationId)).orderBy(member.createdAt, member.id);
  }

  async updateMember(actor: ActorContext, organizationId: string, memberId: string, nextRole: OrgRole) {
    const role = parseInput(organizationRoleChangeSchema, nextRole);
    return this.withLockedOrganization(actor, organizationId, managementRoles, async (tx, managerRole) => {
      const scope = and(eq(member.organizationId, organizationId), eq(member.id, memberId));
      const [target] = await tx.select().from(member).where(scope);
      if (!target) throw new NotFoundError();
      assertCanManageRole(managerRole, target.role, role);
      if (target.role === "owner" && role !== "owner") await this.assertAnotherOwner(tx, organizationId);
      const [updated] = await tx.update(member).set({ role }).where(scope).returning();
      if (!updated) throw new NotFoundError();
      return updated;
    });
  }

  async removeMember(actor: ActorContext, organizationId: string, memberId: string): Promise<void> {
    await this.withLockedOrganization(actor, organizationId, managementRoles, async (tx, managerRole) => {
      const scope = and(eq(member.organizationId, organizationId), eq(member.id, memberId));
      const [target] = await tx.select().from(member).where(scope);
      if (!target) throw new NotFoundError();
      assertCanManageRole(managerRole, target.role);
      if (target.role === "owner") await this.assertAnotherOwner(tx, organizationId);
      await tx.delete(inboxMembers).where(and(eq(inboxMembers.userId, target.userId), inArray(
        inboxMembers.inboxId,
        tx.select({ id: inboxes.id }).from(inboxes).where(eq(inboxes.organizationId, organizationId)),
      )));
      await tx.update(session).set({ activeOrganizationId: null }).where(and(
        eq(session.userId, target.userId), eq(session.activeOrganizationId, organizationId),
      ));
      await tx.delete(member).where(scope);
    });
  }

  async listInvitations(actor: ActorContext, organizationId: string) {
    sessionUserId(actor);
    await this.authz.requireOrganization(actor, organizationId, managementRoles);
    return this.db.select().from(invitation).where(eq(invitation.organizationId, organizationId))
      .orderBy(invitation.createdAt, invitation.id);
  }

  async createInvitation(actor: ActorContext, organizationId: string, input: z.input<typeof createInvitationSchema>) {
    const settings = parseInput(createInvitationSchema, input);
    const inviterId = sessionUserId(actor);
    return this.withLockedOrganization(actor, organizationId, managementRoles, async (tx, managerRole) => {
      assertCanManageRole(managerRole, settings.role);
      const [existingMember] = await tx.select({ id: member.id }).from(member)
        .innerJoin(user, eq(user.id, member.userId))
        .where(and(eq(member.organizationId, organizationId), eq(sql`lower(${user.email})`, settings.email)));
      if (existingMember) throw new InvitationConflictError("already_member");
      const now = new Date();
      const [pending] = await tx.select({ id: invitation.id }).from(invitation).where(and(
        eq(invitation.organizationId, organizationId), eq(invitation.email, settings.email),
        eq(invitation.status, "pending"), gt(invitation.expiresAt, now),
      ));
      if (pending) throw new InvitationConflictError("invitation_exists");
      const [created] = await tx.insert(invitation).values({
        ...settings, id: crypto.randomUUID(), organizationId, inviterId, status: "pending",
        createdAt: now, expiresAt: new Date(now.getTime() + invitationLifetime),
      }).returning();
      if (!created) throw new Error("Invitation insertion returned no row");
      const [invitee] = await tx.select({ id: user.id }).from(user).where(and(
        eq(sql`lower(${user.email})`, settings.email), eq(user.emailVerified, true),
      ));
      if (invitee) {
        const [details] = await tx.select({ organizationName: organization.name, inviterName: user.name })
          .from(organization).innerJoin(user, eq(user.id, inviterId)).where(eq(organization.id, organizationId));
        if (!details) throw new NotFoundError();
        await notify(tx, {
          userIds: [invitee.id], organizationId, kind: "organization.invitation",
          data: { invitationId: created.id, organizationId, ...details, role: settings.role },
        });
      }
      return created;
    });
  }

  async revokeInvitation(actor: ActorContext, organizationId: string, invitationId: string): Promise<void> {
    await this.withLockedOrganization(actor, organizationId, managementRoles, async (tx, managerRole) => {
      const scope = and(eq(invitation.organizationId, organizationId), eq(invitation.id, invitationId));
      const [target] = await tx.select().from(invitation).where(scope);
      if (!target) throw new NotFoundError();
      assertCanManageRole(managerRole, target.role ?? "");
      if (target.status === "canceled") return;
      if (target.status !== "pending") throw new ConflictError("Invitation is no longer pending");
      await tx.update(invitation).set({ status: "canceled" }).where(scope);
    });
  }

  async invitationForManager(actor: ActorContext, organizationId: string, invitationId: string) {
    return this.withLockedOrganization(actor, organizationId, managementRoles, async (tx, managerRole) => {
      const [target] = await tx.select({ id: invitation.id, role: invitation.role }).from(invitation)
        .where(and(eq(invitation.organizationId, organizationId), pendingInvitation(invitationId)));
      if (!target) throw new NotFoundError();
      assertCanManageRole(managerRole, target.role ?? "");
      return target;
    });
  }

  async invitationForRecipient(actor: ActorContext, invitationId: string) {
    const account = await this.authz.requireSessionActor(actor);
    if (!account.emailVerified) throw new NotFoundError();
    const [target] = await this.db.select({ id: invitation.id }).from(invitation).where(and(
      pendingInvitation(invitationId), eq(invitation.email, account.email.toLowerCase()),
    ));
    if (!target) throw new NotFoundError();
    return target;
  }

  async invitationPreview(token: string, secret: string) {
    const id = invitationIdFromToken(token, secret);
    const [target] = await this.db.select({
      email: invitation.email, organizationName: organization.name, existingUserId: user.id,
    }).from(invitation).innerJoin(organization, eq(organization.id, invitation.organizationId))
      .leftJoin(user, eq(user.email, invitation.email)).where(pendingInvitation(id));
    if (!target) throw new NotFoundError();
    return { email: target.email, organizationName: target.organizationName, hasAccount: Boolean(target.existingUserId) };
  }

  async registerInvitedUser(token: string, secret: string, credentials: { name: string; passwordHash: string }) {
    const id = invitationIdFromToken(token, secret);
    return this.db.transaction(async (tx) => {
      const target = await this.lockPendingInvitation(tx, id);
      const [invitee] = await tx.insert(user).values({
        id: crypto.randomUUID(), email: target.email, emailVerified: true, name: credentials.name,
      }).onConflictDoNothing({ target: user.email }).returning({ id: user.id });
      if (!invitee) throw new ConflictError("An account already exists for this invitation");
      await tx.insert(account).values({
        id: crypto.randomUUID(), accountId: invitee.id, userId: invitee.id, providerId: "credential",
        password: credentials.passwordHash,
      });
      return this.joinInvitedMember(tx, invitee.id, target);
    });
  }

  async acceptSignedInvitation(actor: ActorContext, token: string, secret: string) {
    const invitationId = invitationIdFromToken(token, secret);
    return this.db.transaction(async (tx) => {
      const account = await this.authz.requireSessionActor(actor, tx);
      const email = account.email.toLowerCase();
      const target = await this.lockPendingInvitation(tx, invitationId, email);
      if (!account.emailVerified) {
        const [verified] = await tx.update(user).set({ emailVerified: true }).where(and(
          eq(user.id, account.id), eq(user.email, account.email),
        )).returning({ id: user.id });
        if (!verified) throw new NotFoundError();
      }
      return this.joinInvitedMember(tx, account.id, target);
    });
  }

  private async lockPendingInvitation(tx: Transaction, invitationId: string, email?: string) {
    const eligible = () => and(pendingInvitation(invitationId), email === undefined ? undefined : eq(invitation.email, email));
    const [candidate] = await tx.select({ organizationId: invitation.organizationId }).from(invitation).where(eligible());
    if (!candidate) throw new NotFoundError();
    await tx.select({ id: organization.id }).from(organization)
      .where(eq(organization.id, candidate.organizationId)).for("update");
    const [target] = await tx.select().from(invitation).where(eligible());
    const role = z.enum(invitationRoles).safeParse(target?.role);
    if (!target || !role.success) throw new NotFoundError();
    return { ...target, role: role.data };
  }

  private async joinInvitedMember(tx: Transaction, userId: string, target: Awaited<ReturnType<OrganizationService["lockPendingInvitation"]>>) {
    const [joined] = await tx.insert(member).values({
      id: crypto.randomUUID(), organizationId: target.organizationId, userId,
      role: target.role, createdAt: new Date(),
    }).onConflictDoNothing().returning();
    if (!joined) throw new ConflictError("User is already a member");
    await tx.update(invitation).set({ status: "accepted" }).where(eq(invitation.id, target.id));
    return joined;
  }

  private async withLockedOrganization<T>(
    actor: ActorContext,
    organizationId: string,
    roles: readonly OrgRole[],
    apply: (tx: Transaction, role: OrgRole) => Promise<T>,
  ): Promise<T> {
    sessionUserId(actor);
    await this.authz.requireOrganization(actor, organizationId, roles);
    return this.db.transaction(async (tx) => {
      const [locked] = await tx.select({ id: organization.id }).from(organization)
        .where(eq(organization.id, organizationId)).for("update");
      if (!locked) throw new ForbiddenError();
      const { role } = await this.authz.requireOrganization(actor, organizationId, roles, "organizations:manage", tx);
      if (!role) throw new ForbiddenError();
      return apply(tx, role);
    });
  }

  private async assertAnotherOwner(tx: Transaction, organizationId: string): Promise<void> {
    const owners = await tx.select({ id: member.id }).from(member)
      .where(and(eq(member.organizationId, organizationId), eq(member.role, "owner"))).limit(2);
    if (owners.length < 2) throw new ConflictError("Organization must retain an owner");
  }
}
