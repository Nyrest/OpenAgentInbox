import { and, asc, eq, sql } from "drizzle-orm";
import type { Db } from "./client";
import { account, member, organization, user } from "./schema/auth";

type BootstrapAuth = {
  $context: Promise<{
    password: {
      hash(value: string): Promise<string>;
      config: { minPasswordLength: number; maxPasswordLength: number };
    };
  }>;
};

type BootstrapResult = {
  userId: string;
  organizationId: string | null;
  created: boolean;
};

export async function bootstrapInitialAdmin(
  db: Db,
  auth: BootstrapAuth,
  env: Record<string, string | undefined> = process.env,
): Promise<BootstrapResult> {
  // Auth plugins may initialize against the database while resolving the context.
  const { password: authPassword } = await auth.$context;
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(481283506, 2)`);
    const [admin] = await tx.select({ id: user.id }).from(user)
      .where(sql`'admin' = any(string_to_array(${user.role}, ','))`)
      .orderBy(asc(user.createdAt), asc(user.id)).limit(1);
    let userId = admin?.id;
    if (!userId) {
      const email = env.ADMIN_EMAIL?.trim().toLowerCase();
      const password = env.ADMIN_PASSWORD;
      const name = env.ADMIN_NAME?.trim() || "Admin";
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !password) {
        throw new Error("Initial administrator requires a valid ADMIN_EMAIL and ADMIN_PASSWORD");
      }
      const [existing] = await tx.select({ id: user.id }).from(user).where(eq(user.email, email)).limit(1);
      if (existing) throw new Error("Initial administrator email is already assigned");

      const { minPasswordLength, maxPasswordLength } = authPassword.config;
      if (password.length < minPasswordLength || password.length > maxPasswordLength) {
        throw new Error("ADMIN_PASSWORD does not meet the configured password length");
      }
      // Keep Better Auth's credential shape while making the initial user and
      // organization atomic with a single transaction and startup lock.
      const passwordHash = await authPassword.hash(password);
      userId = crypto.randomUUID();
      await tx.insert(user).values({ id: userId, email, name, role: "admin" });
      await tx.insert(account).values({
        id: crypto.randomUUID(),
        accountId: userId,
        userId,
        providerId: "credential",
        password: passwordHash,
      });
    }

    const [existingOrganization] = await tx.select({ id: organization.id }).from(organization).limit(1);
    if (existingOrganization) {
      const [membership] = await tx.select({ organizationId: member.organizationId }).from(member)
        .where(and(eq(member.userId, userId), eq(member.role, "owner")))
        .orderBy(asc(member.createdAt), asc(member.id)).limit(1);
      return { userId, organizationId: membership?.organizationId ?? null, created: !admin };
    }

    const organizationId = crypto.randomUUID();
    await tx.insert(organization).values({ id: organizationId, name: "Default", slug: "default" });
    await tx.insert(member).values({ id: crypto.randomUUID(), organizationId, userId, role: "owner" });
    return { userId, organizationId, created: !admin };
  });
}
