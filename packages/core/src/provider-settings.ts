import { getProviderCapabilities, type ProviderDriver, type ProviderFields } from "@openagentinbox/providers";
import {
  type ProviderSettingsInput, type SetupStep, type SetupStepState, ValidationError,
} from "@openagentinbox/shared";
import { assertSafeExternalUrl, type HostResolver } from "@openagentinbox/shared/ssrf";
import { z } from "zod";

type Env = Record<string, string | undefined>;
type Field = { env: string; schema: z.ZodType<string>; required: boolean; secret: boolean };
type Driver = {
  fields: Record<string, Field>;
  complete?: (fields: ProviderFields) => boolean;
  inferFrom?: readonly string[];
};

const identifier = z.string().trim().min(1).max(256);
const secret = z.string().min(1).max(4096);
const httpUrl = z.url({ protocol: /^https?$/ }).max(2048).refine((value) => {
  const url = new URL(value);
  return !url.username && !url.password && !url.search && !url.hash;
});

function field(env: string, schema: z.ZodType<string> = identifier, required = true): Field {
  return { env, schema, required, secret: false };
}

function credential(env: string, required = true): Field {
  return { env, schema: secret, required, secret: true };
}

function mailDriver(driver: ProviderDriver, fields: Driver["fields"], inferFrom?: readonly string[]): Driver {
  return {
    fields, inferFrom,
    complete(values) {
      if (driver === "ses") {
        const { inboundTopicArn, eventsTopicArn, region } = values;
        if (inboundTopicArn && inboundTopicArn === eventsTopicArn) return false;
        if ([inboundTopicArn, eventsTopicArn].some((topic) => topic && topic.split(":")[3] !== region)) return false;
      }
      const { receive, send } = getProviderCapabilities(driver, values);
      return receive || send;
    },
  };
}

const mailField = (env: string, schema: z.ZodType<string> = identifier) => field(env, schema, false);
const mailSecret = (env: string, schema: z.ZodType<string> = secret): Field => ({ env, schema, required: false, secret: true });
const snsTopic = identifier.regex(/^arn:(aws|aws-us-gov|aws-cn):sns:[a-z0-9-]+:\d{12}:[A-Za-z\d_\-.]{1,256}$/);

export const providerDriverSettings: Record<SetupStep, { selector: string; drivers: Record<string, Driver> }> = {
  mail: {
    selector: "MAIL_PROVIDER",
    drivers: {
      cloudflare: mailDriver("cloudflare", {
        accountId: mailField("CLOUDFLARE_ACCOUNT_ID"),
        apiToken: mailSecret("CLOUDFLARE_API_TOKEN"),
        webhookSecret: mailSecret("CLOUDFLARE_INBOUND_WEBHOOK_SECRET", secret.refine((value) => Buffer.byteLength(value) >= 32)),
        workerName: mailField("CLOUDFLARE_EMAIL_WORKER_NAME"),
        routing: mailField("CLOUDFLARE_EMAIL_ROUTING", z.enum(["all", "addresses"])),
        transport: mailField("CLOUDFLARE_EMAIL_TRANSPORT", z.enum(["rest", "smtp"])),
      }),
      resend: mailDriver("resend", {
        apiKey: mailSecret("RESEND_API_KEY"),
        webhookSecret: mailSecret("RESEND_WEBHOOK_SECRET", secret.regex(/^whsec_[A-Za-z0-9+/]+={0,2}$/)
          .refine((value) => Buffer.from(value.slice(6), "base64").length >= 16)),
      }),
      ses: mailDriver("ses", {
        region: mailField("AWS_REGION", identifier.regex(/^[a-z]{2}(?:-gov)?-[a-z]+-\d$/)),
        accessKeyId: mailSecret("AWS_ACCESS_KEY_ID"),
        secretAccessKey: mailSecret("AWS_SECRET_ACCESS_KEY"),
        sessionToken: mailSecret("AWS_SESSION_TOKEN"),
        inboundTopicArn: mailField("SES_INBOUND_TOPIC_ARN", snsTopic),
        inboundBucket: mailField("SES_INBOUND_BUCKET"),
        inboundObjectPrefix: mailField("SES_INBOUND_OBJECT_PREFIX"),
        configurationSet: mailField("SES_CONFIGURATION_SET"),
        eventsTopicArn: mailField("SES_EVENTS_TOPIC_ARN", snsTopic),
        format: mailField("SES_OUTBOUND_FORMAT", z.enum(["raw", "formatted"])),
      }, ["inboundTopicArn", "inboundBucket", "configurationSet", "eventsTopicArn", "accessKeyId", "secretAccessKey"]),
    },
  },
  embedding: {
    selector: "EMBEDDING_PROVIDER",
    drivers: {
      "openai-compatible": {
        fields: {
          baseUrl: field("EMBEDDING_BASE_URL", httpUrl),
          model: field("EMBEDDING_MODEL"),
          dimensions: field("EMBEDDING_DIMENSIONS", z.string().regex(/^\d+$/)
            .refine((value) => Number(value) >= 1 && Number(value) <= 4096), false),
          apiKey: credential("EMBEDDING_API_KEY", false),
        },
      },
    },
  },
  reranker: {
    selector: "RERANKER_PROVIDER",
    drivers: {
      "cohere-compatible": {
        fields: {
          baseUrl: field("RERANKER_BASE_URL", httpUrl),
          model: field("RERANKER_MODEL"),
          apiKey: credential("RERANKER_API_KEY", false),
        },
      },
    },
  },
};

export type ProviderTarget = { kind: "http" } & Awaited<ReturnType<typeof assertSafeExternalUrl>>;
export type ResolvedProviderSettings = {
  step: SetupStep;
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
  lockedFields: string[];
  envDetected: boolean;
  envComplete: boolean;
  effectiveComplete: boolean;
  effective: Record<string, string>;
  manual: Record<string, string>;
};

function envFields(definition: Driver, env: Env): Record<string, string> {
  const configured: Record<string, string> = {};
  for (const [key, setting] of Object.entries(definition.fields)) {
    const value = env[setting.env];
    if (value !== undefined && value.trim() !== "") configured[key] = setting.schema.safeParse(value).data ?? value;
  }
  return configured;
}

function validateValues(definition: Driver, fields: Record<string, string>): boolean {
  for (const [key, setting] of Object.entries(definition.fields)) {
    const value = fields[key];
    if (value === undefined && !setting.required) continue;
    if (!setting.schema.safeParse(value).success) return false;
  }
  return definition.complete?.(fields) ?? true;
}

function selectEnvironmentDriver(step: SetupStep, env: Env): { locked?: string; suggested?: string; detected: boolean } {
  const { selector, drivers } = providerDriverSettings[step];
  const explicit = env[selector]?.trim();
  if (explicit) return { locked: explicit, detected: true };

  const candidates = Object.entries(drivers).map(([name, definition]) => {
    const fields = envFields(definition, env);
    const detected = definition.inferFrom
      ? definition.inferFrom.some((key) => fields[key] !== undefined)
      : Object.keys(fields).length > 0;
    return { name, complete: validateValues(definition, fields), detected };
  });
  const detected = candidates.filter((candidate) => candidate.detected);
  const complete = detected.filter((candidate) => candidate.complete);
  if (complete.length === 1) return { locked: complete[0]?.name, detected: true };
  return { suggested: detected.length === 1 ? detected[0]?.name : undefined, detected: detected.length > 0 };
}

export function resolveProviderSettings(
  step: SetupStep, env: Env, stored: ProviderSettingsInput, input?: ProviderSettingsInput,
): Selection {
  const environment = selectEnvironmentDriver(step, env);
  if (environment.locked && input?.driver && environment.locked !== input.driver) {
    throw new ValidationError("Provider driver is locked");
  }
  const driver = environment.locked ?? input?.driver ?? stored.driver ?? environment.suggested;
  const drivers = providerDriverSettings[step].drivers;
  const definition = driver && Object.hasOwn(drivers, driver) ? drivers[driver] : undefined;
  if (!driver || !definition) {
    if (input) throw new ValidationError("Select a supported provider driver");
    return {
      driver: null, publicFields: {}, secretFields: [], lockedFields: environment.locked ? ["driver"] : [],
      envDetected: environment.detected, envComplete: false, effectiveComplete: false, effective: {}, manual: {},
    };
  }

  const overrides = envFields(definition, env);
  const manual = Object.fromEntries(Object.entries(stored.driver === driver ? stored.fields ?? {} : {})
    .filter(([key]) => Object.hasOwn(definition.fields, key)));
  for (const [key, value] of Object.entries(input?.fields ?? {})) {
    if (!Object.hasOwn(definition.fields, key)) throw new ValidationError("Unknown provider setting");
    if (Object.hasOwn(overrides, key)) throw new ValidationError("Provider setting is locked");
    const fieldDefinition = definition.fields[key];
    if (!fieldDefinition) throw new ValidationError("Unknown provider setting");
    if (value === "" && !fieldDefinition.required) {
      delete manual[key];
      continue;
    }
    const parsed = fieldDefinition.schema.safeParse(value);
    if (!parsed.success) throw new ValidationError("Invalid provider setting");
    manual[key] = parsed.data;
  }

  const effective = { ...manual, ...overrides };
  const publicFields: Record<string, string> = {};
  const secretFields: string[] = [];
  for (const [key, setting] of Object.entries(definition.fields)) {
    const value = effective[key];
    if (value === undefined) continue;
    if (setting.secret) secretFields.push(key);
    else if (setting.schema.safeParse(value).success) publicFields[key] = value;
  }
  const lockedFields = environment.locked ? ["driver", ...Object.keys(overrides)] : Object.keys(overrides);
  return {
    driver, publicFields, secretFields, lockedFields, manual, effective,
    envDetected: environment.detected || lockedFields.length > 0,
    envComplete: validateValues(definition, overrides),
    effectiveComplete: validateValues(definition, effective),
  };
}

export function setupStepView(selection: Selection, runtimeReady: boolean, savedStatus?: "completed" | "skipped"): SetupStepState {
  const status = runtimeReady && (selection.envComplete || (savedStatus === "completed" && selection.effectiveComplete))
    ? "completed"
    : savedStatus === "skipped" ? "skipped" : "pending";
  return {
    status, driver: selection.driver, fields: selection.publicFields, configuredSecretFields: selection.secretFields,
    lockedFields: selection.lockedFields, envDetected: selection.envDetected,
  };
}
