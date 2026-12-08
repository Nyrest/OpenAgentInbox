import { z } from "zod";
import type { providerDriverSchema } from "./contracts";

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

export const AI_SETUP_STEPS = ["embedding", "reranker"] as const;
export const aiSetupStepSchema = z.enum(AI_SETUP_STEPS);
export const SETUP_STEPS = ["mail", ...AI_SETUP_STEPS] as const;
export const setupStepSchema = z.enum(SETUP_STEPS);
export const setupStepStatusSchema = z.enum(["pending", "completed", "skipped"]);
export const providerSettingsInputSchema = z.strictObject({
  driver: z.string().min(1).max(60).optional(),
  fields: z.record(z.string().min(1).max(100), z.string().max(16384)).optional(),
});
export const aiSetupStepStateSchema = z.object({
  status: setupStepStatusSchema,
  driver: z.string().nullable(),
  fields: z.record(z.string(), z.string()),
  configuredSecretFields: z.array(z.string()),
});
export const setupStateSchema = z.object({
  organizationId: z.string().nullable(),
  steps: z.object({
    mail: z.object({ status: setupStepStatusSchema }),
    domain: z.object({ status: z.enum(["pending", "completed"]) }),
    inbox: z.object({ status: z.enum(["pending", "completed"]) }),
    embedding: aiSetupStepStateSchema,
    reranker: aiSetupStepStateSchema,
  }),
});
export type SetupStep = z.infer<typeof setupStepSchema>;
export type AISetupStep = z.infer<typeof aiSetupStepSchema>;
export type AISetupStepState = z.infer<typeof aiSetupStepStateSchema>;
export type SetupState = z.infer<typeof setupStateSchema>;
export type ProviderSettingsInput = z.infer<typeof providerSettingsInputSchema>;

export type MailProviderDriver = z.infer<typeof providerDriverSchema>;
export type ProviderFieldGroup = "account" | "receiving" | "sending";

const providerFields = {
  cloudflare: [
    { key: "account", fields: [{ key: "accountId" }, { key: "apiToken", secret: true }] },
    { key: "receiving", fields: [{ key: "webhookSecret", secret: true }, { key: "workerName" }] },
    { key: "sending", fields: [{ key: "transport", choices: ["rest", "smtp"] }] },
  ],
  resend: [
    { key: "account", fields: [{ key: "apiKey", secret: true }] },
    { key: "receiving", fields: [{ key: "webhookSecret", secret: true }] },
  ],
  ses: [
    { key: "account", fields: [
      { key: "region" }, { key: "accessKeyId", secret: true },
      { key: "secretAccessKey", secret: true }, { key: "sessionToken", secret: true },
    ] },
    { key: "receiving", fields: [{ key: "inboundTopicArn" }, { key: "inboundBucket" }, { key: "inboundObjectPrefix" }] },
    { key: "sending", fields: [
      { key: "configurationSet" }, { key: "eventsTopicArn" }, { key: "format", choices: ["raw", "formatted"] },
    ] },
  ],
} as const;

type CatalogField = (typeof providerFields)[MailProviderDriver][number]["fields"][number];
type MailField = {
  key: CatalogField["key"];
  secret?: boolean;
  choices?: readonly Extract<CatalogField, { choices: unknown }>["choices"][number][];
};
export const MAIL_PROVIDER_FIELD_GROUPS: Record<MailProviderDriver, readonly {
  key: ProviderFieldGroup; fields: readonly MailField[];
}[]> = providerFields;
