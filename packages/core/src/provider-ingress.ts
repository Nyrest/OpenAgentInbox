import { domains, providerConnections, type Db } from "@openagentinbox/db";
import { limitMimeSource, MimeSizeLimitError, parseMime } from "@openagentinbox/mail-engine";
import { createProviderWebhook, WebhookVerificationError, type InboundMessage, type SesOptions } from "@openagentinbox/providers";
import { AppError, NotFoundError, PayloadTooLargeError, ValidationError } from "@openagentinbox/shared";
import { INBOUND_STAGING_PREFIX, type AttachmentStorage } from "@openagentinbox/storage";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { InboundRouteChangedError } from "./inbound-mail";
import { domainOf, inboundTargets } from "./inbound-routing";
import type { MessageService } from "./message-service";
import type { ProviderService } from "./provider-service";

class WebhookDisabledError extends NotFoundError {}
class ReceiveDisabledError extends ValidationError {}

export function webhookRejectionReason(error: unknown) {
  if (error instanceof WebhookVerificationError) return "invalid_signature";
  if (error instanceof WebhookDisabledError || error instanceof ReceiveDisabledError) return "receive_disabled";
  if (error instanceof NotFoundError) return "unknown_provider";
  if (error instanceof PayloadTooLargeError || error instanceof MimeSizeLimitError) return "too_large";
  if (error instanceof AppError && error.status < 500) return "invalid_request";
  return "processing_error";
}

export class ProviderIngressService {
  constructor(
    private readonly db: Db,
    private readonly storage: AttachmentStorage,
    private readonly providers: ProviderService,
    private readonly messages: MessageService,
    private readonly options: SesOptions = {},
  ) {}

  async receive(providerId: string, request: Request): Promise<void> {
    const [connection] = await this.db.select({
      organizationId: providerConnections.organizationId, enabled: providerConnections.enabled,
    }).from(providerConnections).where(and(
      eq(providerConnections.id, providerId), isNull(providerConnections.archivedAt),
    ));
    if (!connection) throw new NotFoundError();
    if (!connection.enabled) throw new WebhookDisabledError();

    const { organizationId } = connection;
    const settings = await this.providers.readConnectionSettings(organizationId, providerId);
    if (!settings.enabled) throw new WebhookDisabledError();
    const adapter = createProviderWebhook(settings.driver, settings.fields, this.options);
    if (!adapter) throw new WebhookDisabledError();
    const result = await adapter.handleWebhook(request);
    if (result.messages.length && !settings.capabilities.receive) {
      throw new ReceiveDisabledError("Provider does not support receiving mail");
    }
    await this.messages.recordDeliveryEvents(organizationId, providerId, result.events);
    for (const message of result.messages) {
      await this.routeInbound(organizationId, providerId, message);
    }
  }

  private async routeInbound(organizationId: string, providerId: string, message: InboundMessage) {
    const stageKey = `${INBOUND_STAGING_PREFIX}${crypto.randomUUID()}.eml`;
    try {
      await this.storage.upload(stageKey, limitMimeSource(message.raw), { contentType: "message/rfc822" });
      let addresses = message.recipients;
      if (!addresses?.length) {
        const parsed = await parseMime(await this.storage.download(stageKey));
        addresses = [...parsed.to, ...parsed.cc, ...parsed.bcc].map(({ address }) => address);
      }
      const recipients = [...new Set(addresses.map((address) => address.trim()).filter(Boolean))];
      const targets = await this.findTargets(organizationId, providerId, recipients);
      for (const [inboxId, route] of targets) {
        const raw = await this.storage.download(stageKey);
        try {
          await this.messages.ingest({
            organizationId, inboxId, route, providerConnectionId: providerId, providerMessageKey: message.key,
            legacyProviderMessageKey: message.legacyKey, previousDelivery: message.previousDelivery,
            envelopeSender: message.sender, originalRaw: message.originalRaw, raw,
          });
        } catch (error) {
          if (!raw.locked) await raw.cancel().catch(() => {});
          if (!(error instanceof InboundRouteChangedError)) throw error;
          // The route changed between target lookup and the ingestion transaction.
          console.warn(JSON.stringify({ event: "inbound_unroutable", organizationId, providerId, count: 1 }));
        }
      }
    } catch (error) {
      // A missing staged or newly uploaded object must trigger redelivery.
      if (error instanceof NotFoundError) throw new AppError("internal_error", "Inbound mail temporarily unavailable", 503);
      throw error;
    } finally {
      await this.storage.delete(stageKey).catch(() => {
        console.error(JSON.stringify({ event: "inbound_stage_cleanup_failed" }));
      });
    }
  }

  private async findTargets(organizationId: string, providerId: string, recipients: string[]) {
    const names = [...new Set(recipients.filter((recipient) => recipient.includes("@")).map(domainOf))];
    const served = names.length ? await this.db.select({ id: domains.id, name: domains.name, subaddressing: domains.subaddressing })
      .from(domains).where(and(
        eq(domains.organizationId, organizationId), eq(domains.status, "verified"),
        eq(domains.receiveProviderId, providerId), inArray(sql`lower(${domains.name})`, names),
      )) : [];
    const targets = new Map<string, { domainId: string; recipient: string }>();
    let unroutable = recipients.length === 0 ? 1 : 0;
    if (served.length) {
      for (const target of await inboundTargets(this.db, organizationId, served, recipients)) {
        if (target) targets.set(target.inboxId, { domainId: target.domainId, recipient: target.recipient });
        else unroutable++;
      }
    } else {
      unroutable += recipients.length;
    }
    if (unroutable) console.warn(JSON.stringify({ event: "inbound_unroutable", organizationId, providerId, count: unroutable }));
    return targets;
  }
}
