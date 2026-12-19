const messageSizeLimit = 25 * 1024 * 1024;
const encoder = new TextEncoder();
const retryDelays = [150, 300];
const receiverTimeout = 10_000;
const userAgent = "Mozilla/5.0 (compatible; OpenAgentInbox-EmailWorker/1.0; +https://github.com/openagentinbox)";

type WorkerEnv = {
  OAI_WEBHOOK_URL?: string;
  OAI_WEBHOOK_SECRET?: string;
  ALLOWED_RECIPIENT_DOMAINS?: string;
  MAX_MESSAGE_BYTES?: string | number;
};

type IncomingEmail = {
  readonly from: string;
  readonly to: string;
  readonly raw: ReadableStream<Uint8Array>;
  readonly rawSize: number;
  setReject(reason: string): void;
};

type WorkerOptions = {
  allowLoopbackHttp?: boolean;
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
};

function webhookUrl(value: string | undefined, allowLoopbackHttp: boolean): URL | null {
  try {
    if (!value) return null;
    const url = new URL(value);
    const loopback = url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "[::1]");
    if (url.protocol !== "https:" && !(allowLoopbackHttp && loopback)) return null;
    if (url.username || url.password || url.href.includes("?") || url.href.includes("#") || url.hostname.endsWith(".invalid")) return null;
    return url;
  } catch {
    return null;
  }
}

function signingSecret(value: string | undefined) {
  if (!value || value.trim() !== value) return null;
  const secret = encoder.encode(value);
  return secret.byteLength >= 32 ? secret : null;
}

function sizeLimit(value: WorkerEnv["MAX_MESSAGE_BYTES"]): number | null {
  const configured = value === undefined ? messageSizeLimit : Number(value);
  return Number.isSafeInteger(configured) && configured > 0 && configured <= messageSizeLimit ? configured : null;
}

function recipientAllowed(to: string, configured: string | undefined) {
  if (!configured?.trim()) return true;
  const separator = to.lastIndexOf("@");
  const domain = to.slice(separator + 1).toLowerCase();
  return separator > 0 && domain.length > 0 && configured.split(",").some((entry) => entry.trim().toLowerCase() === domain);
}

function hex(value: ArrayBuffer): string {
  return Array.from(new Uint8Array(value), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function readMime(message: IncomingEmail, limit: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (message.rawSize > limit) return null;
  if (!Number.isSafeInteger(message.rawSize) || message.rawSize < 0) throw new Error("Invalid inbound MIME length");
  const bytes = new Uint8Array(message.rawSize);
  const reader = message.raw.getReader();
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const nextSize = size + chunk.value.byteLength;
      if (nextSize > bytes.length) {
        await reader.cancel();
        if (nextSize > limit) return null;
        throw new Error("Unexpected inbound MIME length");
      }
      bytes.set(chunk.value, size);
      size = nextSize;
    }
  } finally {
    reader.releaseLock();
  }
  if (size !== bytes.byteLength) throw new Error("Incomplete inbound MIME");
  return bytes;
}

export function createEmailWorker(options: WorkerOptions = {}) {
  const allowLoopbackHttp = options.allowLoopbackHttp === true;
  const post = options.fetch ?? globalThis.fetch;
  return {
    async email(message: IncomingEmail, env: WorkerEnv, _ctx?: unknown): Promise<void> {
      const endpoint = webhookUrl(env.OAI_WEBHOOK_URL, allowLoopbackHttp);
      const secret = signingSecret(env.OAI_WEBHOOK_SECRET);
      const limit = sizeLimit(env.MAX_MESSAGE_BYTES);
      if (!endpoint || !secret || limit === null) throw new Error("OpenAgentInbox Worker configuration is invalid");
      const from = message.from.trim();
      const to = message.to.trim();
      if (!recipientAllowed(to, env.ALLOWED_RECIPIENT_DOMAINS)) {
        message.setReject("Recipient domain is not allowed");
        return;
      }
      const raw = await readMime(message, limit);
      if (!raw) {
        message.setReject("Message exceeds the allowed size");
        return;
      }

      const timestamp = String(Math.floor(Date.now() / 1000));
      const digest = hex(await crypto.subtle.digest("SHA-256", raw));
      const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const signed = [timestamp, from, to, endpoint.pathname, digest].join("\n");
      const signature = hex(await crypto.subtle.sign("HMAC", key, encoder.encode(signed)));
      const headers = {
        "content-type": "message/rfc822",
        "user-agent": userAgent,
        "x-oai-timestamp": timestamp,
        "x-oai-from": from,
        "x-oai-to": to,
        "x-oai-signature": signature,
      };
      let reportedBlock = false;
      for (const delay of [...retryDelays, undefined]) {
        const response = await post(endpoint.href, {
          method: "POST", headers, body: raw, redirect: "manual", signal: AbortSignal.timeout(receiverTimeout),
        }).catch(() => null);
        await response?.body?.cancel().catch(() => {});
        if (response?.ok) return;
        const status = response?.status ?? null;
        const mitigated = response?.headers.get("cf-mitigated") ?? null;
        const blocked = mitigated !== null || ((status === 403 || status === 503)
          && response?.headers.get("server")?.toLowerCase() === "cloudflare"
          && response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() === "text/html");
        if (blocked) {
          if (!reportedBlock) {
            console.error(JSON.stringify({ event: "webhook_blocked", status, mitigated, ray: response?.headers.get("cf-ray") ?? null }));
            reportedBlock = true;
          }
        } else if (status !== null && status >= 400 && status < 500 && ![408, 425, 429].includes(status)) {
          console.error(JSON.stringify({ event: "webhook_rejected", status }));
          return message.setReject("Recipient server rejected the message (HTTP " + status + ")");
        } else if (!delay) {
          console.error(JSON.stringify({ event: "webhook_unavailable", status }));
        }
        if (delay !== undefined) await new Promise((resolve) => setTimeout(resolve, delay));
      }
      throw new Error("OpenAgentInbox did not accept the email");
    },

    fetch(request: Request, env: WorkerEnv, _ctx?: unknown): Response {
      const { pathname } = new URL(request.url);
      const headers = { "cache-control": "no-store" };
      if (pathname !== "/" && pathname !== "/health") return new Response(null, { status: 404, headers });
      if (request.method !== "GET") return new Response(null, { status: 405, headers: { ...headers, allow: "GET" } });
      const webhookConfigured = webhookUrl(env.OAI_WEBHOOK_URL, allowLoopbackHttp) !== null;
      const secretConfigured = signingSecret(env.OAI_WEBHOOK_SECRET) !== null;
      const configured = webhookConfigured && secretConfigured && sizeLimit(env.MAX_MESSAGE_BYTES) !== null;
      return Response.json({ configured, webhookConfigured, secretConfigured }, { status: configured ? 200 : 503, headers });
    },
  };
}

export default createEmailWorker();
