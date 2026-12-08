import { ValidationError } from "@openagentinbox/shared";
import { parseObject, ProviderError, requestJson, textField, type ProviderFetch } from "./common";

export const RESEND_WEBHOOK_EVENTS = [
  "email.received", "email.sent", "email.delivered", "email.delivery_delayed", "email.bounced", "email.complained", "email.failed", "email.suppressed",
];

export class ResendWebhooksClient {
  private readonly authorization: string;

  constructor(apiKey: string, private readonly fetcher: ProviderFetch = fetch) {
    if (!/^[\x21-\x7e]{8,512}$/.test(apiKey.trim())) throw new ValidationError("This doesn't look like a Resend API key");
    this.authorization = `Bearer ${apiKey.trim()}`;
  }

  async ensure(endpoint: string, events: string[]): Promise<{ id: string; signingSecret: string; created: boolean }> {
    const existing = await this.find(endpoint);
    const wanted = [...new Set(events)];
    let webhook: Record<string, unknown>;
    if (existing) {
      const id = textField(existing.id);
      if (!id) throw new ProviderError("Resend returned a webhook without an ID", "temporary");
      const path = `/webhooks/${encodeURIComponent(id)}`;
      const current = Array.isArray(existing.events) ? new Set(existing.events) : new Set();
      const eventsChanged = current.size !== wanted.length || wanted.some((event) => !current.has(event));
      if (eventsChanged || existing.status === "disabled") {
        await this.call(path, { method: "PATCH", body: JSON.stringify({
          events: eventsChanged ? wanted : undefined,
          status: existing.status === "disabled" ? "enabled" : undefined,
        }) });
      }
      webhook = await this.call(path);
    } else {
      webhook = await this.call("/webhooks", { method: "POST", body: JSON.stringify({ endpoint, events: wanted }) });
    }
    const id = textField(webhook.id);
    const signingSecret = textField(webhook.signing_secret);
    if (!id || !signingSecret) throw new ProviderError("Resend returned incomplete webhook details", "temporary");
    return { id, signingSecret, created: !existing };
  }

  private async find(endpoint: string): Promise<Record<string, unknown> | undefined> {
    let path = "/webhooks";
    const cursors = new Set<string>();
    for (;;) {
      const list = await this.call(path);
      if (!Array.isArray(list.data)) throw new ProviderError("Resend returned an invalid webhook list", "temporary");
      const entries = list.data.map(parseObject);
      const match = entries.find((entry) => entry.endpoint === endpoint);
      if (match || list.has_more !== true) return match;
      const after = textField(entries.at(-1)?.id);
      if (!after || cursors.has(after)) throw new ProviderError("Resend returned an invalid webhook cursor", "temporary");
      cursors.add(after);
      path = `/webhooks?${new URLSearchParams({ limit: "100", after })}`;
    }
  }

  private call(path: string, init: RequestInit = {}) {
    return requestJson(this.fetcher, `https://api.resend.com${path}`, {
      ...init,
      headers: { authorization: this.authorization, "content-type": "application/json" },
    });
  }
}
