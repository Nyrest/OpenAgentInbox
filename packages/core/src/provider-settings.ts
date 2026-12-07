import { getProviderCapabilities, type ProviderDriver } from "@openagentinbox/providers";
import {
  MAIL_PROVIDER_FIELD_GROUPS, type ProviderSettingsInput, type AISetupStep, type AISetupStepState, ValidationError,
} from "@openagentinbox/shared";
import { assertSafeExternalUrl, type HostResolver } from "@openagentinbox/shared/ssrf";
import { z } from "zod";

type Field = { schema: z.ZodType<string>; required?: boolean; secret?: boolean };

const identifier = z.string().trim().min(1).max(256);
const secret = z.string().min(1).max(4096);
const httpUrl = z.url({ protocol: /^https?$/ }).max(2048).refine((value) => {
  const url = new URL(value);
  return !url.username && !url.password && !url.search && !url.hash;
});

const snsTopic = identifier.regex(/^arn:(aws|aws-us-gov|aws-cn):sns:[a-z0-9-]+:\d{12}:[A-Za-z\d_\-.]{1,256}$/);
const mailValidators: Partial<Record<ProviderDriver, Record<string, z.ZodType<string>>>> = {
  cloudflare: { webhookSecret: secret.refine((value) => Buffer.byteLength(value) >= 32) },
  resend: { webhookSecret: secret.regex(/^whsec_[A-Za-z0-9+/]+={0,2}$/)
    .refine((value) => Buffer.from(value.slice(6), "base64").length >= 16) },
  ses: {
    region: identifier.regex(/^[a-z]{2}(?:-gov)?-[a-z]+-\d$/),
    inboundTopicArn: snsTopic, eventsTopicArn: snsTopic,
  },
};

const aiDriverSettings: Record<AISetupStep, Record<string, Record<string, Field>>> = {
  embedding: {
    "openai-compatible": {
      baseUrl: { schema: httpUrl, required: true },
      model: { schema: identifier, required: true },
      dimensions: { schema: z.string().regex(/^\d+$/).refine((value) => Number(value) >= 1 && Number(value) <= 4096) },
      apiKey: { schema: secret, secret: true },
    },
  },
  reranker: {
    "cohere-compatible": {
      baseUrl: { schema: httpUrl, required: true },
      model: { schema: identifier, required: true },
      apiKey: { schema: secret, secret: true },
    },
  },
};

export type ProviderTarget = { kind: "http" } & Awaited<ReturnType<typeof assertSafeExternalUrl>>;
export type ResolvedProviderSettings = {
  step: AISetupStep;
  driver: string;
  fields: Readonly<Record<string, string>>;
  target?: ProviderTarget;
};
/** Dial a validated target address and use the original hostname for TLS identity. */
export type ConnectionVerifier = (settings: ResolvedProviderSettings) => Promise<void | "unavailable">;

export async function verifyProviderTarget(
  fields: Readonly<Record<string, string>>, resolve?: HostResolver,
): Promise<ProviderTarget | undefined> {
  if (fields.baseUrl) return { kind: "http", ...await assertSafeExternalUrl(fields.baseUrl, resolve) };
  return undefined;
}

type Selection = {
  driver: string | null;
  publicFields: Record<string, string>;
  secretFields: string[];
  complete: boolean;
  fields: Record<string, string>;
};

function validateValues(definitions: Record<string, Field>, fields: Record<string, string>): boolean {
  for (const [key, setting] of Object.entries(definitions)) {
    const value = fields[key];
    if (value === undefined && !setting.required) continue;
    if (!setting.schema.safeParse(value).success) return false;
  }
  return true;
}

function mergeSettings(
  definitions: Record<string, Field>, stored: Record<string, string>, input: Record<string, string>,
) {
  const fields = Object.fromEntries(Object.entries(stored).filter(([key]) => Object.hasOwn(definitions, key)));
  for (const [key, value] of Object.entries(input)) {
    const setting = Object.hasOwn(definitions, key) ? definitions[key] : undefined;
    if (!setting) throw new ValidationError("Unknown provider setting");
    if (value === "" && !setting.required) {
      delete fields[key];
      continue;
    }
    const parsed = setting.schema.safeParse(value);
    if (!parsed.success) throw new ValidationError("Invalid provider setting");
    fields[key] = parsed.data;
  }
  return fields;
}

function describeSettings(definitions: Record<string, Field>, fields: Record<string, string>) {
  const publicFields: Record<string, string> = {};
  const secretFields: string[] = [];
  for (const [key, setting] of Object.entries(definitions)) {
    const value = fields[key];
    if (value === undefined) continue;
    if (setting.secret) secretFields.push(key);
    else if (setting.schema.safeParse(value).success) publicFields[key] = value;
  }
  return { publicFields, secretFields };
}

export function resolveMailProviderSettings(driver: ProviderDriver, stored: Record<string, string>, input?: Record<string, string>) {
  const definitions = Object.fromEntries(MAIL_PROVIDER_FIELD_GROUPS[driver].flatMap(({ fields }) =>
    fields.map((field) => [field.key, {
      secret: field.secret,
      schema: mailValidators[driver]?.[field.key] ?? (field.choices ? z.enum(field.choices) : field.secret ? secret : identifier),
    }] as const),
  ));
  const fields = mergeSettings(definitions, stored, input ?? {});
  const capabilities = getProviderCapabilities(driver, fields);
  const { inboundTopicArn, eventsTopicArn, region } = fields;
  const validTopics = driver !== "ses" || ((!inboundTopicArn || inboundTopicArn !== eventsTopicArn)
    && [inboundTopicArn, eventsTopicArn].every((topic) => !topic || topic.split(":")[3] === region));
  const complete = validateValues(definitions, fields) && validTopics && (capabilities.receive || capabilities.send);
  return { fields, capabilities, complete, ...describeSettings(definitions, fields) };
}

export function resolveAIProviderSettings(
  step: AISetupStep, stored: ProviderSettingsInput, input?: ProviderSettingsInput,
): Selection {
  const driver = input?.driver ?? stored.driver;
  const drivers = aiDriverSettings[step];
  const definitions = driver && Object.hasOwn(drivers, driver) ? drivers[driver] : undefined;
  if (!driver || !definitions) {
    if (input) throw new ValidationError("Select a supported provider driver");
    return { driver: null, publicFields: {}, secretFields: [], complete: false, fields: {} };
  }

  const previous = stored.driver === driver ? stored.fields ?? {} : {};
  const fields = mergeSettings(definitions, previous, input?.fields ?? {});
  if (previous.baseUrl !== fields.baseUrl && input?.fields?.apiKey === undefined) delete fields.apiKey;
  return { driver, fields, complete: validateValues(definitions, fields), ...describeSettings(definitions, fields) };
}

export function setupStepView(selection: Selection, runtimeReady: boolean, savedStatus?: "completed" | "skipped"): AISetupStepState {
  const status = runtimeReady && savedStatus === "completed" && selection.complete
    ? "completed"
    : savedStatus === "skipped" ? "skipped" : "pending";
  return {
    status, driver: selection.driver, fields: selection.publicFields, configuredSecretFields: selection.secretFields,
  };
}
