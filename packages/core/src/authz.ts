import { inboxes, inboxMembers, member, organization, user, type Db } from "@openagentinbox/db";
import {
  actorContextSchema,
  DomainNotAllowedError,
  ForbiddenError,
  inboxPermissionSchema,
  orgRoleSchema,
  UnauthorizedError,
  type ActorContext,
  type InboxPermission,
  type OrgRole,
  type Scope,
} from "@openagentinbox/shared";
import { and, eq, inArray } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

type SessionIdentity = { userId: string; credentialId?: string };
type CredentialGrants = { scopes: Scope[]; inboxIds?: string[]; credentialId?: string };
type ApiKeyIdentity = CredentialGrants & { userId?: string | null; organizationId: string; domainIds?: string[] };
type OAuthIdentity = CredentialGrants & { userId: string; organizationId?: string; audiences?: string[] };

export interface AuthVerifier {
  verifySession(headers: Headers): Promise<SessionIdentity | null>;
  verifyApiKey(key: string): Promise<ApiKeyIdentity | null>;
  verifyOAuthToken(token: string): Promise<OAuthIdentity | null>;
}

type AuthorizationReader = Pick<Db, "select">;
type OrganizationAccess = { role: OrgRole | null };

const permissionRanks: Record<InboxPermission, number> = { read: 1, send: 2, manage: 3 };
const inboxScopes: Record<InboxPermission, Scope> = {
  read: "inboxes:read",
  send: "messages:send",
  manage: "inboxes:manage",
};
const organizationKeyManagementScopes = new Set<Scope>([
  "inboxes:manage", "domains:manage", "providers:manage", "events:manage",
]);

/** Apply alongside the organization check. Provider management remains organization-wide. */
export function domainRestriction(actor: ActorContext, column: AnyPgColumn<{ data: string }>) {
  return actor.domainIds ? inArray(column, actor.domainIds) : undefined;
}

/** A new domain has no ID and cannot be on a key's allowlist. */
export function requireAllowedDomain(actor: ActorContext, domainId: string | undefined) {
  if (actor.domainIds && (!domainId || !actor.domainIds.includes(domainId))) {
    throw new DomainNotAllowedError();
  }
}

export function hasScope(actor: ActorContext, scope: Scope): boolean {
  return actor.credential === "session" || actor.scopes.includes(scope);
}

export class AuthzService {
  constructor(
    private readonly db: AuthorizationReader,
    private readonly verifier: AuthVerifier,
  ) {}

  async authenticate(headers: Headers): Promise<ActorContext> {
    const apiKey = headers.get("x-api-key");
    const authorization = headers.get("authorization");
    if (apiKey !== null && authorization !== null) throw new UnauthorizedError();
    if (apiKey !== null) {
      if (!apiKey.trim()) throw new UnauthorizedError();
      const identity = await this.verifier.verifyApiKey(apiKey);
      if (!identity) throw new UnauthorizedError();
      return this.validateActor({ ...identity, credential: "apiKey", userId: identity.userId ?? null });
    }
    if (authorization !== null) {
      const token = /^Bearer ([^\s,]+)$/i.exec(authorization)?.[1];
      if (!token) throw new UnauthorizedError();
      const identity = await this.verifier.verifyOAuthToken(token);
      if (!identity) throw new UnauthorizedError();
      return this.validateActor({ ...identity, credential: "oauth" });
    }
    return this.requireSession(headers);
  }

  async requireSession(headers: Headers): Promise<ActorContext> {
    if (headers.has("x-api-key") || headers.has("authorization")) throw new UnauthorizedError();
    const identity = await this.verifier.verifySession(headers);
    if (!identity) throw new UnauthorizedError();
    return this.validateActor({ ...identity, credential: "session", scopes: [] });
  }

  private async validateActor(candidate: unknown): Promise<ActorContext> {
    const parsed = actorContextSchema.safeParse(candidate);
    if (!parsed.success) throw new UnauthorizedError();
    if (parsed.data.credential === "apiKey" ? !parsed.data.organizationId : !parsed.data.userId) {
      throw new UnauthorizedError();
    }
    if (parsed.data.userId) await this.getActiveUser(parsed.data.userId, this.db);
    return parsed.data;
  }

  private async getActiveUser(userId: string, db: AuthorizationReader) {
    const [account] = await db.select({
      id: user.id,
      email: user.email,
      emailVerified: user.emailVerified,
      role: user.role,
      banned: user.banned,
      banExpires: user.banExpires,
    }).from(user).where(eq(user.id, userId));
    if (!account || (account.banned && (!account.banExpires || account.banExpires.getTime() > Date.now()))) {
      throw new UnauthorizedError();
    }
    return account;
  }

  async requireSessionActor(actor: ActorContext, db: AuthorizationReader = this.db) {
    if (actor.credential !== "session" || !actor.userId) throw new UnauthorizedError();
    return this.getActiveUser(actor.userId, db);
  }

  async requirePlatformAdmin(actor: ActorContext, db: AuthorizationReader = this.db): Promise<void> {
    const account = await this.requireSessionActor(actor, db);
    if (!account.role?.split(",").includes("admin")) throw new ForbiddenError();
  }

  requireScope(actor: ActorContext, scope: Scope): void {
    if (!hasScope(actor, scope)) throw new ForbiddenError();
  }

  async requireOrganization(
    actor: ActorContext,
    organizationId: string,
    roles?: readonly OrgRole[],
    scope: Scope = "organizations:read",
    db: AuthorizationReader = this.db,
  ): Promise<OrganizationAccess> {
    this.requireScope(actor, scope);
    if (actor.inboxIds !== undefined) throw new ForbiddenError();
    // An organization-owned key receives its authority from the explicit scope granted by an owner or admin.
    const scopedServiceAccount = actor.credential === "apiKey" && !actor.userId &&
      roles?.includes("admin") && organizationKeyManagementScopes.has(scope);
    return this.organizationAccess(actor, organizationId, scopedServiceAccount ? undefined : roles, db);
  }

  async requireDomainManagement(
    actor: ActorContext, organizationId: string, domainId: string | undefined, db: AuthorizationReader = this.db,
  ) {
    await this.requireOrganization(actor, organizationId, ["owner", "admin"], "domains:manage", db);
    requireAllowedDomain(actor, domainId);
  }

  async organizationAccess(
    actor: ActorContext, organizationId: string, roles: readonly OrgRole[] | undefined, db: AuthorizationReader,
  ): Promise<OrganizationAccess> {
    if (actor.organizationId !== undefined && actor.organizationId !== organizationId) throw new ForbiddenError();
    if (actor.credential === "apiKey" && actor.organizationId !== organizationId) throw new ForbiddenError();
    if (!actor.userId) {
      if (actor.credential !== "apiKey" || roles) throw new ForbiddenError();
      const [existing] = await db.select({ id: organization.id }).from(organization)
        .where(eq(organization.id, organizationId));
      if (!existing) throw new ForbiddenError();
      return { role: null };
    }

    await this.getActiveUser(actor.userId, db);
    const [membership] = await db.select({ role: member.role }).from(member)
      .where(and(eq(member.organizationId, organizationId), eq(member.userId, actor.userId)));
    const role = orgRoleSchema.safeParse(membership?.role);
    if (!role.success || (roles && !roles.includes(role.data))) throw new ForbiddenError();
    return { role: role.data };
  }

  async requireInbox(
    actor: ActorContext,
    inboxId: string,
    permission: InboxPermission,
    scope: Scope = inboxScopes[permission],
    db: AuthorizationReader = this.db,
  ): Promise<{ organizationId: string }> {
    this.requireScope(actor, scope);
    if (actor.inboxIds !== undefined && !actor.inboxIds.includes(inboxId)) throw new ForbiddenError();
    const [inbox] = await db.select({ organizationId: inboxes.organizationId }).from(inboxes)
      .where(and(eq(inboxes.id, inboxId), domainRestriction(actor, inboxes.domainId)));
    if (!inbox) throw new ForbiddenError();
    const { role } = await this.organizationAccess(actor, inbox.organizationId, undefined, db);
    if (role === null || role === "owner" || role === "admin") return inbox;
    if (!actor.userId || (role === "viewer" && permission !== "read")) throw new ForbiddenError();

    const [membership] = await db.select({ permission: inboxMembers.permission }).from(inboxMembers)
      .where(and(eq(inboxMembers.inboxId, inboxId), eq(inboxMembers.userId, actor.userId)));
    const granted = inboxPermissionSchema.safeParse(membership?.permission);
    if (!granted.success || permissionRanks[granted.data] < permissionRanks[permission]) {
      throw new ForbiddenError();
    }
    return inbox;
  }
}
