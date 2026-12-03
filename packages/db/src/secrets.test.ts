import { describe, expect, test } from "bun:test";
import { decryptSecret, encryptSecret, redactConfigSecrets, redactSecret } from "./secrets";

describe("secrets", () => {
  const hexKey = "a1".repeat(32);
  const alternativeKey = "a0".repeat(32);
  const base64Key = Buffer.from(hexKey, "hex").toString("base64");

  test("supports hex, base64, base64url and passphrases with independent 12-byte IVs", () => {
    const secret = "key ☃ / пароль";
    const encrypted = encryptSecret(secret, hexKey);
    expect(encryptSecret(secret, hexKey)).not.toBe(encrypted);
    const [format, iv, , tag] = encrypted.split(":");
    expect(format).toBe("v1");
    expect(Buffer.from(iv!, "base64url")).toHaveLength(12);
    expect(Buffer.from(tag!, "base64url")).toHaveLength(16);
    expect(decryptSecret(encrypted, base64Key)).toBe(secret);
    expect(decryptSecret(encrypted, `hex:${hexKey}`)).toBe(secret);
    expect(decryptSecret(encrypted, `base64:${Buffer.from(hexKey, "hex").toString("base64url")}`)).toBe(secret);
    expect(decryptSecret(encryptSecret("", "a passphrase"), "a passphrase")).toBe("");
    expect(() => encryptSecret(secret, "base64:incorrect")).toThrow("Invalid base64");
  });

  test("rejects wrong keys, ciphertext and tag edits, and malformed envelopes", () => {
    const encrypted = encryptSecret("credentials", hexKey);
    expect(() => decryptSecret(encrypted, alternativeKey)).toThrow();
    const parts = encrypted.split(":");
    for (const index of [1, 2, 3]) {
      const modified = [...parts];
      modified[index] = (parts[index]?.startsWith("A") ? "B" : "A") + parts[index]!.slice(1);
      expect(() => decryptSecret(modified.join(":"), hexKey)).toThrow();
    }
    expect(() => decryptSecret("v2:bad:bad:bad", hexKey)).toThrow();
  });

  test("redacts nested, encoded, and URL credentials without mutating the input", () => {
    const input = {
      host: "smtp.example.test",
      password: "password-value",
      access_key_id: "access-id",
      nested: [{ webhookSigningSecret: "signing-secret", apiToken: "token", emails: ["a@example.test"] }],
      connection: "postgres://user:password@localhost/db",
      endpoint: "https://example.test/?apiKey=private",
      DATABASE_URL: "postgres://example.test",
    };
    expect(redactSecret(input)).toBe("[REDACTED]");
    expect(redactConfigSecrets(input)).toEqual({
      host: "smtp.example.test",
      password: "[REDACTED]",
      access_key_id: "[REDACTED]",
      nested: [{ webhookSigningSecret: "[REDACTED]", apiToken: "[REDACTED]", emails: ["a@example.test"] }],
      connection: "[REDACTED]",
      endpoint: "[REDACTED]",
      DATABASE_URL: "[REDACTED]",
    });
    expect(input.password).toBe("password-value");
  });
});
