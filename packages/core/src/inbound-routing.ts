import { domains, inboxAliases, inboxes, type Db } from "@openagentinbox/db";
import { and, eq, inArray, or, sql } from "drizzle-orm";

export const domainOf = (recipient: string) => recipient.slice(recipient.lastIndexOf("@") + 1).toLowerCase();

export function subaddressOf(recipient: string) {
  const plus = recipient.indexOf("+");
  const at = recipient.lastIndexOf("@");
  return plus >= 0 && plus < at ? recipient.slice(plus + 1, at) || null : null;
}

/** Both the batched ingress lookup and the transaction must select the same winning address. */
export async function inboundTargets(
  db: Pick<Db, "select">, organizationId: string,
  served: { id: string; name: string; subaddressing: boolean }[], recipients: string[],
) {
  const byName = new Map(served.map((domain) => [domain.name.toLowerCase(), domain]));
  const routes = recipients.map((recipient) => {
    const domain = recipient.includes("@") ? byName.get(domainOf(recipient)) : undefined;
    const email = recipient.toLowerCase();
    const plus = email.indexOf("+");
    const base = domain?.subaddressing && plus > 0 && plus < email.lastIndexOf("@")
      ? email.slice(0, plus) + "@" + domainOf(email) : undefined;
    return { domainId: domain?.id, recipient, email, base };
  });
  const candidates = [...new Set(routes.flatMap(({ email, base }) => base ? [email, base] : [email]))];
  const domainIds = served.map(({ id }) => id);
  const [direct, aliases] = await Promise.all([
    db.select({ inboxId: inboxes.id, domainId: inboxes.domainId, email: inboxes.email, catchAll: inboxes.isCatchAll })
      .from(inboxes).where(and(
        eq(inboxes.organizationId, organizationId), eq(inboxes.active, true), inArray(inboxes.domainId, domainIds),
        or(eq(inboxes.isCatchAll, true), inArray(sql`lower(${inboxes.email})`, candidates)),
      )),
    db.select({ inboxId: inboxAliases.inboxId, domainId: inboxAliases.domainId, email: inboxAliases.email })
      .from(inboxAliases).innerJoin(inboxes, and(
        eq(inboxes.organizationId, inboxAliases.organizationId), eq(inboxes.id, inboxAliases.inboxId), eq(inboxes.active, true),
      )).innerJoin(domains, and(
        eq(domains.organizationId, inboxes.organizationId), eq(domains.id, inboxes.domainId), eq(domains.status, "verified"),
      )).where(and(
        eq(inboxAliases.organizationId, organizationId), eq(inboxAliases.active, true),
        inArray(inboxAliases.domainId, domainIds), inArray(sql`lower(${inboxAliases.email})`, candidates),
      )),
  ]);
  const exact = new Map([...direct, ...aliases].map((target) => [target.email.toLowerCase(), target]));
  const catchAll = new Map(direct.filter((target) => target.catchAll).map((target) => [target.domainId, target]));
  return routes.map(({ domainId, recipient, email, base }) => {
    if (!domainId) return null;
    const match = (address: string) => {
      const target = exact.get(address);
      return target?.domainId === domainId ? target : undefined;
    };
    const target = match(email) ?? (base ? match(base) : undefined) ?? catchAll.get(domainId);
    return target ? { inboxId: target.inboxId, domainId, recipient } : null;
  });
}
