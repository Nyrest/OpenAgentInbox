import { inboxFilters, type Db } from "@openagentinbox/db";
import { ConflictError, NotFoundError, UnauthorizedError, type ActorContext } from "@openagentinbox/shared";
import { and, DrizzleQueryError, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { AuthzService } from "./authz";
import { inboxFilterCriteriaSchema } from "./inbox-filter-input";
import { mailIdSchema, parseMailInput } from "./mail-input";

export const inboxFilterListSchema = z.strictObject({ organizationId: mailIdSchema });
export const inboxFilterSaveSchema = inboxFilterListSchema.extend({
  id: mailIdSchema.optional(),
  name: z.string().trim().min(1).max(80),
  criteria: inboxFilterCriteriaSchema.refine((criteria) => Object.values(criteria).some((value) => value !== undefined)),
});
export const inboxFilterDeleteSchema = inboxFilterListSchema.extend({ id: mailIdSchema });

const filterFields = { id: inboxFilters.id, name: inboxFilters.name, criteria: inboxFilters.criteria };

function readFilter({ id, name, criteria }: Pick<typeof inboxFilters.$inferSelect, "id" | "name" | "criteria">) {
  return { id, name, criteria: inboxFilterCriteriaSchema.parse(criteria) };
}

export class InboxFilterService {
  constructor(private readonly db: Db, private readonly authz: AuthzService) {}

  async list(actor: ActorContext, input: z.input<typeof inboxFilterListSchema>) {
    const { organizationId } = parseMailInput(inboxFilterListSchema, input);
    const userId = await this.requireMember(actor, organizationId);
    const results = await this.db.select(filterFields).from(inboxFilters)
      .where(and(eq(inboxFilters.organizationId, organizationId), eq(inboxFilters.userId, userId)))
      .orderBy(sql`lower(${inboxFilters.name})`, inboxFilters.id);
    return results.map(readFilter);
  }

  async save(actor: ActorContext, input: z.input<typeof inboxFilterSaveSchema>) {
    const { organizationId, id, name, criteria } = parseMailInput(inboxFilterSaveSchema, input);
    const userId = await this.requireMember(actor, organizationId);
    try {
      const values = { name, criteria, updatedAt: new Date() };
      const [saved] = id
        ? await this.db.update(inboxFilters).set(values).where(and(
          eq(inboxFilters.id, id), eq(inboxFilters.organizationId, organizationId), eq(inboxFilters.userId, userId),
        )).returning(filterFields)
        : await this.db.insert(inboxFilters).values({ ...values, organizationId, userId }).returning(filterFields);
      if (!saved) throw new NotFoundError();
      return readFilter(saved);
    } catch (error) {
      const cause = error instanceof DrizzleQueryError ? error.cause : error;
      if (typeof cause === "object" && cause !== null && "code" in cause && cause.code === "23505") {
        throw new ConflictError("Filter name is already in use");
      }
      throw error;
    }
  }

  async remove(actor: ActorContext, input: z.input<typeof inboxFilterDeleteSchema>): Promise<void> {
    const { organizationId, id } = parseMailInput(inboxFilterDeleteSchema, input);
    const userId = await this.requireMember(actor, organizationId);
    const [removed] = await this.db.delete(inboxFilters).where(and(
      eq(inboxFilters.id, id), eq(inboxFilters.organizationId, organizationId), eq(inboxFilters.userId, userId),
    )).returning({ id: inboxFilters.id });
    if (!removed) throw new NotFoundError();
  }

  private async requireMember(actor: ActorContext, organizationId: string): Promise<string> {
    if (actor.credential !== "session" || !actor.userId) throw new UnauthorizedError();
    await this.authz.requireOrganization(actor, organizationId);
    return actor.userId;
  }
}
