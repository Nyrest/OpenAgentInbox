import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from "node:crypto";

const version = "v1";
const aad = Buffer.from("OpenAgentInbox credential v1", "utf8");
const redacted = "[REDACTED]";
let lastPassphraseKey: { fingerprint: string; key: Buffer } | undefined;

function encryptionKey(value: string | undefined): Buffer {
  if (!value?.trim()) throw new Error("APP_ENCRYPTION_KEY is required");
  if (value.startsWith("hex:")) {
    const hex = value.slice(4);
    if (!/^[\da-f]{64}$/i.test(hex)) throw new Error("Invalid hex APP_ENCRYPTION_KEY");
    return Buffer.from(hex, "hex");
  }
  if (value.startsWith("base64:")) {
    const decoded = decodeBase64Key(value.slice(7));
    if (!decoded) throw new Error("Invalid base64 APP_ENCRYPTION_KEY");
    return decoded;
  }
  if (/^[\da-f]{64}$/i.test(value)) return Buffer.from(value, "hex");
  const decoded = decodeBase64Key(value);
  if (decoded) return decoded;
  // A process normally uses one app key. Avoid running scrypt for each credential read.
  const fingerprint = createHash("sha256").update(value).digest("hex");
  if (lastPassphraseKey?.fingerprint !== fingerprint) {
    lastPassphraseKey = { fingerprint, key: scryptSync(value, "openagentinbox/app-encryption-key/v1", 32) };
  }
  return lastPassphraseKey.key;
}

function decodeBase64Key(value: string): Buffer | undefined {
  if (!/^(?:[A-Za-z0-9+/]{43}=?|[A-Za-z0-9_-]{43}=?)$/.test(value)) return;
  const decoded = Buffer.from(value, "base64");
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/").replace(/=$/, "");
  if (decoded.length === 32 && decoded.toString("base64").replace(/=$/, "") === normalized) return decoded;
}

function decodePart(encoded: string): Buffer {
  const bytes = Buffer.from(encoded, "base64url");
  if (bytes.toString("base64url") !== encoded) throw new Error("Invalid encrypted secret encoding");
  return bytes;
}

export function encryptSecret(value: string, key = process.env.APP_ENCRYPTION_KEY): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(key), iv, { authTagLength: 16 });
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return [version, iv.toString("base64url"), ciphertext.toString("base64url"), cipher.getAuthTag().toString("base64url")].join(":");
}

export function decryptSecret(value: string, key = process.env.APP_ENCRYPTION_KEY): string {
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
