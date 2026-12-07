import { z } from "zod";

const required = z.string({ error: "is required" }).refine((value) => value.trim().length > 0, "must not be empty");
export const databaseUrlSchema = required;

const storageFields = z.object({
  S3_ENDPOINT: z.url({ protocol: /^https?$/, error: "must be an HTTP(S) URL" }).optional(),
  S3_BUCKET: required,
  S3_ACCESS_KEY_ID: required,
  S3_SECRET_ACCESS_KEY: required,
  S3_REGION: required.default("us-east-1"),
  S3_FORCE_PATH_STYLE: z.enum(["true", "false"], { error: 'must be "true" or "false"' }).optional(),
});

function withPathStyle<T extends z.output<typeof storageFields>>(env: T) {
  const { S3_FORCE_PATH_STYLE, ...settings } = env;
  return { ...settings, S3_FORCE_PATH_STYLE: S3_FORCE_PATH_STYLE === undefined
    ? settings.S3_ENDPOINT !== undefined : S3_FORCE_PATH_STYLE === "true" };
}

export const storageEnvSchema = storageFields.transform(withPathStyle);

export const serverEnvSchema = z.object({
  DATABASE_URL: databaseUrlSchema,
  BETTER_AUTH_SECRET: z.string({ error: "is required" })
    .refine((value) => Buffer.byteLength(value, "utf8") >= 32, "must contain at least 32 bytes"),
  BETTER_AUTH_URL: z.string().refine((value) => /^https?:\/\/[^/?#@\\\s]+\/?$/i.test(value) && URL.canParse(value),
    "must be an HTTP(S) origin").transform((value) => new URL(value).origin).default("http://localhost:3000"),
  PORT: z.string().refine((value) => /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 65535,
    "must be an integer from 1 to 65535").transform(Number).default(3000),
  ...storageFields.shape,
}).transform(withPathStyle);

export type ServerEnv = z.output<typeof serverEnvSchema>;

export class EnvError extends Error {
  override name = "EnvError";
}

export function loadServerEnv(env: Record<string, string | undefined> = process.env): ServerEnv {
  const result = serverEnvSchema.safeParse(env);
  if (result.success) return result.data;
  const problems = result.error.issues.map(({ path, message }) => `- ${path.join(".")}: ${message}`);
  throw new EnvError(["Invalid server configuration:", ...problems].join("\n"));
}

export function startupErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/([a-z][a-z\d+.-]*:\/\/)[^\s/?#]*@/gi, "$1***@");
}
