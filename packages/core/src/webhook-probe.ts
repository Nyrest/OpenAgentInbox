import { cloudflareWorkerUserAgent, type ProviderFetch } from "@openagentinbox/providers";
import { pinnedHttpRequest } from "@openagentinbox/shared/pinned-http";

/** Probe without a signature or message. A 401 from ingress is the expected success case. */
export async function probeWebhookEndpoint(url: string, fetch?: ProviderFetch): Promise<"reachable" | "challenged" | "unreachable"> {
  const request = {
    method: "POST" as const, body: "", signal: AbortSignal.timeout(10_000),
    headers: { "content-type": "message/rfc822", "user-agent": cloudflareWorkerUserAgent },
  };
  try {
    // The production transport pins public DNS results and never follows redirects.
    const response = fetch
      ? await fetch(url, { ...request, redirect: "manual" })
      : await pinnedHttpRequest(url, { ...request, maxResponseBytes: 0 });
    await response.body?.cancel().catch(() => {});
    const { status, headers } = response;
    const cloudflare = headers.get("server")?.toLowerCase() === "cloudflare";
    if (headers.has("cf-mitigated") || ((status === 403 || status === 503) && cloudflare
      && headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() === "text/html")) return "challenged";
    return cloudflare && status >= 500 ? "unreachable" : "reachable";
  } catch {
    return "unreachable";
  }
}
