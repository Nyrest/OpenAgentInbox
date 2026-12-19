import { ValidationError } from "@openagentinbox/shared";
import { parseObject, textField, type ProviderFetch } from "./common";
import { ResendSetupError, resendSetupAttempt, resendSetupRequest, retryResendSetup } from "./resend-setup";

export const RESEND_WEBHOOK_EVENTS = [
  "email.received", "email.sent", "email.delivered", "email.delivery_delayed", "email.bounced", "email.complained", "email.failed", "email.suppressed",
];

export class ResendWebhooksClient {
  private readonly apiKey: string;

  constructor(apiKey: string, private readonly fetcher: ProviderFetch = fetch) {
    if (!/^[\x21-\x7e]{8,512}$/.test(apiKey.trim())) throw new ValidationError("This doesn't look like a Resend API key");
    this.apiKey = apiKey.trim();
  }

  async ensure(endpoint: string, events: string[]): Promise<{ id: string; signingSecret: string; created: boolean }> {
    const candidates = await this.find(endpoint);
    const wanted = [...new Set(events)];
    let verified: Record<string, unknown> | undefined;
    for (const id of candidates) {
      verified = await this.reconcile(id, endpoint, wanted);
      if (verified) break;
    }
    const webhook = verified ?? await this.call("/webhooks", { method: "POST", body: JSON.stringify({ endpoint, events: wanted }) });
    const id = textField(webhook.id);
    const signingSecret = textField(webhook.signing_secret);
    if (!id || !signingSecret) throw new ResendSetupError("invalidResponse", "Resend returned incomplete webhook details");
    return { id, signingSecret, created: !verified };
  }

  private reconcile(id: string, endpoint: string, wanted: string[]) {
    const path = `/webhooks/${encodeURIComponent(id)}`;
    const retrieve = async (attempt: number) => {
      try {
        const current = await resendSetupAttempt(this.fetcher, path, this.apiKey, {}, attempt);
        return current.id === id && current.endpoint === endpoint ? current : undefined;
      } catch (error) {
        if (error instanceof ResendSetupError && error.responseCode === "404") return undefined;
        throw error;
      }
    };
    // A list entry can be stale. Repeat the ownership check after any throttled write, too.
    return retryResendSetup(async attempt => {
      let webhook = await retrieve(attempt);
      if (!webhook) return undefined;
      const current = new Set(Array.isArray(webhook.events) ? webhook.events : []);
      const eventsChanged = current.size !== wanted.length || wanted.some(event => !current.has(event));
      if (eventsChanged || webhook.status === "disabled") {
        await resendSetupAttempt(this.fetcher, path, this.apiKey, { method: "PATCH", body: JSON.stringify({
          events: eventsChanged ? wanted : undefined,
          status: webhook.status === "disabled" ? "enabled" : undefined,
        }) }, attempt);
        if (!webhook.signing_secret) {
          webhook = await retrieve(attempt);
          if (!webhook) return undefined;
        }
      }
      if (webhook.signing_secret == null || webhook.signing_secret === "") {
        webhook = await resendSetupAttempt(this.fetcher, path + "/signing-secret/rotate", this.apiKey, { method: "POST" }, attempt);
        if (webhook.id !== id) throw new ResendSetupError("invalidResponse", "Unexpected rotated webhook ID");
      }
      return webhook;
    });
  }

  private async find(endpoint: string): Promise<Set<string>> {
    let path = "/webhooks";
    const matches = new Set<string>();
    const cursors = new Set<string>();
    for (;;) {
      const list = await this.call(path);
      if (!Array.isArray(list.data)) throw new ResendSetupError("invalidResponse", "Resend returned an invalid webhook list");
      const entries = list.data.map(parseObject);
      for (const entry of entries) {
        if (entry.endpoint !== endpoint) continue;
        const id = textField(entry.id);
        if (!id || !/^[\w-]+$/.test(id)) throw new ResendSetupError("invalidResponse", "Invalid webhook ID");
        matches.add(id);
      }
      if (list.has_more !== true) return matches;
      const after = textField(entries.at(-1)?.id);
      if (!after || cursors.has(after)) throw new ResendSetupError("invalidResponse", "Resend returned an invalid webhook cursor");
      cursors.add(after);
      path = `/webhooks?${new URLSearchParams({ limit: "100", after })}`;
    }
  }

  private call(path: string, init: RequestInit = {}) {
    return resendSetupRequest(this.fetcher, path, this.apiKey, init);
  }
}
