import { expect, test } from "bun:test";
import { EnvError, loadServerEnv, startupErrorMessage } from "./env";

const required = {
  DATABASE_URL: "postgresql://host/database",
  BETTER_AUTH_SECRET: "🔑".repeat(8),
  S3_BUCKET: "attachments",
  S3_ACCESS_KEY_ID: "access-key",
  S3_SECRET_ACCESS_KEY: "secret-key",
};

test("fills defaults, normalizes the auth origin and uses path style with S3 endpoints", () => {
  expect(loadServerEnv(required)).toEqual({
    ...required, BETTER_AUTH_URL: "http://localhost:3000", PORT: 3000, S3_REGION: "us-east-1", S3_FORCE_PATH_STYLE: false,
  });
  const env = { ...required, BETTER_AUTH_URL: "HTTPS://MAIL.EXAMPLE:443/", PORT: "65535", S3_ENDPOINT: "http://rustfs:9000" };
  expect(loadServerEnv(env)).toMatchObject({ BETTER_AUTH_URL: "https://mail.example", PORT: 65535, S3_FORCE_PATH_STYLE: true });
  expect(loadServerEnv({ ...env, S3_FORCE_PATH_STYLE: "false" }).S3_FORCE_PATH_STYLE).toBe(false);
  expect(loadServerEnv({ ...required, S3_FORCE_PATH_STYLE: "true" }).S3_FORCE_PATH_STYLE).toBe(true);
});

test("reports all invalid fields without exposing input values", () => {
  const invalid = {
    DATABASE_URL: "", BETTER_AUTH_URL: "https://user:sensitive-url-password@host", BETTER_AUTH_SECRET: "sensitive-secret",
    PORT: "65536", S3_ENDPOINT: "ftp://host", S3_FORCE_PATH_STYLE: "sensitive-path-style",
  };
  expect(() => loadServerEnv(invalid)).toThrow(EnvError);
  try {
    loadServerEnv(invalid);
  } catch (error) {
    const message = (error as Error).message;
    const [header, ...issues] = message.split("\n");
    expect(header).toBe("Invalid server configuration:");
    expect(issues.map((line) => line.split(":")[0])).toEqual([
      "- DATABASE_URL", "- BETTER_AUTH_SECRET", "- BETTER_AUTH_URL", "- PORT", "- S3_ENDPOINT",
      "- S3_BUCKET", "- S3_ACCESS_KEY_ID", "- S3_SECRET_ACCESS_KEY", "- S3_FORCE_PATH_STYLE",
    ]);
    expect(message).not.toContain("sensitive");
  }
  for (const suffix of ["/nested", "/a/..", "?q=1", "#", "?"]) {
    expect(() => loadServerEnv({ ...required, BETTER_AUTH_URL: "http://localhost:3000" + suffix })).toThrow(EnvError);
  }
});

test("redacts URL credentials from startup errors", () => {
  expect(startupErrorMessage(new Error("Cannot connect to postgresql://user:p%40ss@db:5432/mail\nTry again")))
    .toBe("Cannot connect to postgresql://***@db:5432/mail\nTry again");
  expect(startupErrorMessage("https://user:password@host/" )).toBe("https://***@host/");
});
