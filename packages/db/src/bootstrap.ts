import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import type { Db } from "./client";
import { account, member, organization, user } from "./schema/auth";
import { platformSettings } from "./schema/configuration";

const setupTokensKey = "system.setupTokens";
const initialAdminLock = sql`select pg_advisory_xact_lock(481283506, 2)`;

type BootstrapAuth = {
  $context: Promise<{
    password: {
      hash(value: string): Promise<string>;
      config: { minPasswordLength: number; maxPasswordLength: number };
    };
  }>;
};

export class InitialAdminError extends Error {
  override name = "InitialAdminError";

  constructor(readonly code: "already_initialized" | "email_taken" | "invalid_input") {
    super(code);
  }
}

function platformAdmins(db: Pick<Db, "select">) {
  return db.select({ id: user.id }).from(user).where(sql`'admin' = any(string_to_array(${user.role}, ','))`);
}

export async function hasPlatformAdmin(db: Pick<Db, "select">): Promise<boolean> {
  return (await platformAdmins(db).limit(1)).length > 0;
}

async function findOwnerOrganization(db: Pick<Db, "select">, userId: string): Promise<string | null> {
  const [membership] = await db.select({ organizationId: member.organizationId }).from(member)
    .where(and(eq(member.userId, userId), eq(member.role, "owner")))
    .orderBy(asc(member.createdAt), asc(member.id)).limit(1);
  return membership?.organizationId ?? null;
}

export async function getPlatformAdminOrganizationId(db: Pick<Db, "select">): Promise<string | null> {
  const [admin] = await platformAdmins(db).orderBy(asc(user.createdAt), asc(user.id)).limit(1);
  return admin ? findOwnerOrganization(db, admin.id) : null;
}

async function readSetupTokens(db: Pick<Db, "select">) {
  const [setting] = await db.select({ value: platformSettings.value }).from(platformSettings)
    .where(eq(platformSettings.key, setupTokensKey));
  return Array.isArray(setting?.value) ? setting.value : [];
}

function hashSetupToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export async function issueInitialSetupToken(db: Db): Promise<string | null> {
  return db.transaction(async (tx) => {
    await tx.execute(initialAdminLock);
    if (await hasPlatformAdmin(tx)) return null;
    const token = randomBytes(32).toString("base64url");
    const updatedAt = new Date();
    const previous = await readSetupTokens(tx);
    const value = [...previous.slice(-9), { hash: hashSetupToken(token), createdAt: updatedAt.toISOString() }];
    await tx.insert(platformSettings).values({ key: setupTokensKey, value, updatedAt })
      .onConflictDoUpdate({ target: platformSettings.key, set: { value, updatedAt } });
    return token;
  });
}

export async function verifyInitialSetupToken(db: Db, token: string): Promise<boolean> {
  const candidate = Buffer.from(hashSetupToken(token), "hex");
  let matches = false;
  for (const { hash } of await readSetupTokens(db)) {
    const stored = Buffer.from(hash, "hex");
    if (stored.length === candidate.length) matches = timingSafeEqual(stored, candidate) || matches;
  }
  return matches;
}

export async function createInitialAdmin(
  db: Db,
  auth: BootstrapAuth,
  { name, email, password }: { name: string; email: string; password: string },
): Promise<{ userId: string; organizationId: string | null }> {
  // Auth plugins may initialize against the database while resolving the context.
  const { password: authPassword } = await auth.$context;
  return db.transaction(async (tx) => {
    await tx.execute(initialAdminLock);
    if (await hasPlatformAdmin(tx)) throw new InitialAdminError("already_initialized");
    const { minPasswordLength, maxPasswordLength } = authPassword.config;
    if (password.length < minPasswordLength || password.length > maxPasswordLength) {
      throw new InitialAdminError("invalid_input");
    }

    const userId = crypto.randomUUID();
    const [inserted] = await tx.insert(user).values({
      id: userId, email: email.trim().toLowerCase(), name: name.trim(), role: "admin", emailVerified: true,
    })
      .onConflictDoNothing({ target: user.email }).returning({ id: user.id });
    if (!inserted) throw new InitialAdminError("email_taken");
    await tx.insert(account).values({
      id: crypto.randomUUID(),
      accountId: userId,
      userId,
      providerId: "credential",
      password: await authPassword.hash(password),
    });
    await tx.delete(platformSettings).where(eq(platformSettings.key, setupTokensKey));

    const [existingOrganization] = await tx.select({ id: organization.id }).from(organization).limit(1);
    if (existingOrganization) {
      return { userId, organizationId: await findOwnerOrganization(tx, userId) };
    }

    const organizationId = crypto.randomUUID();
    await tx.insert(organization).values({ id: organizationId, name: "Default", slug: "default" });
    await tx.insert(member).values({ id: crypto.randomUUID(), organizationId, userId, role: "owner" });
    return { userId, organizationId };
  });
}
