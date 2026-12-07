import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Db } from "./client";
import { platformSettings } from "./schema/configuration";

const version = "v1";
const aad = Buffer.from("OpenAgentInbox credential v1", "utf8");
const redacted = "[REDACTED]";
const credentialKeys = new Map<string, Buffer>();

function encryptionKey(secret = process.env.BETTER_AUTH_SECRET): Buffer {
  if (!secret) throw new Error("BETTER_AUTH_SECRET is required");
  const fingerprint = createHash("sha256").update(secret).digest("hex");
  let key = credentialKeys.get(fingerprint);
  if (!key) {
    key = Buffer.from(hkdfSync("sha256", secret, "", "openagentinbox/credential-encryption/v1", 32));
    credentialKeys.set(fingerprint, key);
  }
  return key;
}

function decodePart(encoded: string): Buffer {
  const bytes = Buffer.from(encoded, "base64url");
  if (bytes.toString("base64url") !== encoded) throw new Error("Invalid encrypted secret encoding");
  return bytes;
}

export function encryptSecret(value: string, key?: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(key), iv, { authTagLength: 16 });
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return [version, iv.toString("base64url"), ciphertext.toString("base64url"), cipher.getAuthTag().toString("base64url")].join(":");
}

export function decryptSecret(value: string, key?: string): string {
  const [format, encodedIv, encodedCiphertext, encodedTag, ...extra] = value.split(":");
  if (format !== version || !encodedIv || encodedCiphertext === undefined || !encodedTag || extra.length) {
    throw new Error("Invalid encrypted secret format");
  }
  const iv = decodePart(encodedIv);
  const tag = decodePart(encodedTag);
  if (iv.length !== 12 || tag.length !== 16) throw new Error("Invalid encrypted secret format");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(key), iv, { authTagLength: 16 });
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  const ciphertext = decodePart(encodedCiphertext);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

export async function verifyEncryptionKey(db: Db, secret: string): Promise<void> {
  const key = "system.encryptionCanary";
  const plaintext = "openagentinbox";
  const read = async () => {
    const [row] = await db.select({ value: platformSettings.value }).from(platformSettings).where(eq(platformSettings.key, key));
    return row;
  };
  let row = await read();
  if (!row) {
    await db.insert(platformSettings).values({ key, value: { encrypted: encryptSecret(plaintext, secret) } }).onConflictDoNothing();
    row = await read();
  }
  try {
    if (typeof row?.value === "object" && "encrypted" in row.value && decryptSecret(row.value.encrypted, secret) === plaintext) return;
  } catch {
    // Every invalid canary gets the same actionable error.
  }
  throw new Error("BETTER_AUTH_SECRET does not match the secret this database was set up with. Restore the previous BETTER_AUTH_SECRET; stored provider credentials cannot be decrypted with a different one.");
}

export function redactSecret(_value: unknown): string {
  return redacted;
}

function isSecretKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  return normalized === "key" || normalized === "auth" || normalized === "authorization"
    || normalized === "cookie" || normalized === "databaseurl"
    || /password|passphrase|secret|token|credentials?|apikey|accesskey|privatekey|authorization|encrypted/.test(normalized);
}

export function redactConfigSecrets<T extends Record<string, unknown>>(config: T): Record<string, unknown> {
  const seen = new WeakSet<object>();
  const visit = (value: unknown): unknown => {
    if (typeof value === "string" && /^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
      try {
        const url = new URL(value);
        if (url.username || url.password || [...url.searchParams.keys()].some(isSecretKey)) return redacted;
      } catch {
        return redacted;
      }
    }
    if (typeof value !== "object" || value === null) return value;
    if (seen.has(value)) return redacted;
    seen.add(value);
    if (Array.isArray(value)) return value.map(visit);
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, isSecretKey(key) ? redactSecret(item) : visit(item)]));
  };

  return visit(config) as Record<string, unknown>;
}
