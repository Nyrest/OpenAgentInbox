import { expect, test } from "bun:test";
import { probeWebhookEndpoint } from "../src/webhook-probe";

const endpoint = "https://app.example.org/webhooks/providers/id";

test("probe sends an empty unsigned Worker POST and accepts an origin 401", async () => {
  let request: Request | undefined;
  const result = await probeWebhookEndpoint(endpoint, async (url, init) => {
    request = new Request(url, init);
    return new Response(null, { status: 401, headers: { server: "cloudflare" } });
  });
  expect(result).toBe("reachable");
  expect(request?.url).toBe(endpoint);
  expect(request?.method).toBe("POST");
  expect(request?.redirect).toBe("manual");
  expect(await request?.text()).toBe("");
  expect(request?.headers.get("content-type")).toBe("message/rfc822");
  expect(request?.headers.get("user-agent")).toBe("Mozilla/5.0 (compatible; OpenAgentInbox-EmailWorker/1.0; +https://github.com/openagentinbox)");
  expect(request?.headers.has("x-oai-signature")).toBe(false);
});

test("probe separates challenges and Cloudflare gateway errors from origin responses", async () => {
  const html = { server: "Cloudflare", "content-type": "text/html; charset=utf-8" };
  for (const [status, headers, result] of [
    [403, { "cf-mitigated": "challenge" }, "challenged"],
    [429, { "cf-mitigated": "" }, "challenged"],
    [403, html, "challenged"], [503, html, "challenged"], [522, html, "unreachable"],
    [503, { server: "cloudflare" }, "unreachable"], [403, { server: "cloudflare" }, "unexpected"],
    [503, { "content-type": "text/html" }, "unexpected"], [302, { location: "http://localhost/" }, "unexpected"],
    [404, {}, "unexpected"], [200, {}, "unexpected"],
  ] as const) {
    expect(await probeWebhookEndpoint(endpoint, async () => new Response(null, { status, headers }))).toBe(result);
  }
});

test("probe reports network, timeout and SSRF failures as unreachable", async () => {
  for (const error of [new TypeError("network"), new DOMException("timeout", "TimeoutError")]) {
    expect(await probeWebhookEndpoint(endpoint, async () => { throw error; })).toBe("unreachable");
  }
  expect(await probeWebhookEndpoint("https://127.0.0.1/webhooks/providers/id")).toBe("unreachable");
});
