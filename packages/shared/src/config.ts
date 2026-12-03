import { z } from "zod";

export const SUPPORTED_LOCALES = ["en", "zh-CN", "zh-TW", "ja", "es"] as const;
export const localeSchema = z.enum(SUPPORTED_LOCALES);
export const themeSchema = z.enum(["system", "light", "dark"]);
export const timezoneSchema = z.string().min(1).max(128).refine((timeZone) => {
  try {
    new Intl.DateTimeFormat("en", { timeZone });
    return true;
  } catch {
    return false;
  }
});
export type Locale = z.infer<typeof localeSchema>;
export type Theme = z.infer<typeof themeSchema>;

export const userPreferencesSchema = z.object({
  locale: localeSchema.nullable(),
  theme: themeSchema,
  timezone: timezoneSchema,
});
export type UserPreferences = z.infer<typeof userPreferencesSchema>;

export const SETUP_STEPS = ["inbound", "outbound", "embedding", "reranker"] as const;
export const setupStepSchema = z.enum(SETUP_STEPS);
export const setupStepStatusSchema = z.enum(["pending", "completed", "skipped"]);
export const providerSettingsInputSchema = z.strictObject({
  driver: z.string().min(1).max(60).optional(),
  fields: z.record(z.string().min(1).max(100), z.string().max(16384)).optional(),
});
export const setupStepStateSchema = z.object({
  status: setupStepStatusSchema,
  driver: z.string().nullable(),
  fields: z.record(z.string(), z.string()),
  configuredSecretFields: z.array(z.string()),
  lockedFields: z.array(z.string()),
  envDetected: z.boolean(),
});
export const setupStateSchema = z.object({
  steps: z.record(setupStepSchema, setupStepStateSchema),
});
export type SetupStep = z.infer<typeof setupStepSchema>;
export type SetupStepState = z.infer<typeof setupStepStateSchema>;
export type SetupState = z.infer<typeof setupStateSchema>;
export type ProviderSettingsInput = z.infer<typeof providerSettingsInputSchema>;
