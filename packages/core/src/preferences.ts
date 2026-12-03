import { user, type Db } from "@openagentinbox/db";
import {
  localeSchema,
  themeSchema,
  timezoneSchema,
  UnauthorizedError,
  userPreferencesSchema,
  ValidationError,
  type ActorContext,
  type UserPreferences,
} from "@openagentinbox/shared";
import { and, eq, isNull, lte, or } from "drizzle-orm";
import { z } from "zod";

const preferenceFields = { locale: user.locale, theme: user.theme, timezone: user.timezone };

export const userPreferencesUpdateSchema = userPreferencesSchema.strict().partial().refine(
  (input) => input.locale !== undefined || input.theme !== undefined || input.timezone !== undefined,
);
export type UserPreferencesUpdate = z.input<typeof userPreferencesUpdateSchema>;

function activeSessionUser(actor: ActorContext) {
  if (actor.credential !== "session" || !actor.userId) throw new UnauthorizedError();
  return and(eq(user.id, actor.userId), or(eq(user.banned, false), isNull(user.banned), lte(user.banExpires, new Date())));
}

function normalize(row: { locale: string | null; theme: string | null; timezone: string | null }): UserPreferences {
  return {
    locale: localeSchema.safeParse(row.locale).data ?? null,
    theme: themeSchema.safeParse(row.theme).data ?? "system",
    timezone: timezoneSchema.safeParse(row.timezone).data ?? "UTC",
  };
}

export class UserPreferenceService {
  constructor(private readonly db: Db) {}

  async get(actor: ActorContext): Promise<UserPreferences> {
    const [account] = await this.db.select(preferenceFields).from(user).where(activeSessionUser(actor));
    if (!account) throw new UnauthorizedError();
    return normalize(account);
  }

  async update(actor: ActorContext, input: UserPreferencesUpdate): Promise<UserPreferences> {
    const parsed = userPreferencesUpdateSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError("Invalid user preferences");
    const [account] = await this.db.update(user).set({ ...parsed.data, updatedAt: new Date() })
      .where(activeSessionUser(actor)).returning(preferenceFields);
    if (!account) throw new UnauthorizedError();
    return normalize(account);
  }
}
