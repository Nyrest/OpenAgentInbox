import { inboxAliases, inboxes, providerConnections, type Db } from "@openagentinbox/db";
import { limitMimeSource, parseMime } from "@openagentinbox/mail-engine";
import { createInboundProvider, createOutboundProvider, type InboundMessage } from "@openagentinbox/providers";
import { NotFoundError, ValidationError } from "@openagentinbox/shared";
import { INBOUND_STAGING_PREFIX, type AttachmentStorage } from "@openagentinbox/storage";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { MessageService } from "./message-service";
import type { ProviderService } from "./provider-service";

type IngressRoute = "cloudflare" | "resend-inbound" | "resend-events" | "ses";

export class ProviderIngressService {
  constructor(
    private readonly db: Db,
    private readonly storage: AttachmentStorage,
    private readonly providers: ProviderService,
    private readonly messages: MessageService,
  ) {}

  async receive(connectionId: string, route: IngressRoute, request: Request): Promise<void> {
    const [connection] = await this.db.select({
      org: providerConnections.organizationId,
      direction: providerConnections.direction,
      driver: providerConnections.driver,
      isDefault: providerConnections.isDefault,
    }).from(providerConnections).where(and(eq(providerConnections.id, connectionId), eq(providerConnections.enabled, true)));
    const expectedDriver = route.startsWith("resend-") ? "resend" : route;
    const expectedDirection = route === "ses" ? undefined : route === "resend-events" ? "outbound" : "inbound";
    if (!connection || connection.driver !== expectedDriver ||
        (expectedDirection && connection.direction !== expectedDirection)) throw new NotFoundError();

    const settings = await this.providers.getRuntimeConnection(connection.org, connectionId, connection.direction);
    const adapter = settings.direction === "inbound"
      ? createInboundProvider(settings.driver, settings.fields)
      : createOutboundProvider(settings.driver, settings.fields);
    if (!adapter.handleWebhook) throw new NotFoundError();
    const result = await adapter.handleWebhook(request);
    if (settings.direction === "outbound") {
      if (result.messages.length) throw new ValidationError("Unexpected inbound mail on a delivery endpoint");
      await this.messages.recordDeliveryEvents(connectionId, result.events);
    } else {
      for (const message of result.messages) {
        await this.routeInbound(connection.org, connectionId, connection.isDefault, message);
      }
    }
  }

  private async routeInbound(organizationId: string, connectionId: string, isDefaultConnection: boolean, message: InboundMessage) {
    const stageKey = `${INBOUND_STAGING_PREFIX}${crypto.randomUUID()}.eml`;
    try {
      await this.storage.upload(stageKey, limitMimeSource(message.raw), { contentType: "message/rfc822" });
      let addresses = message.recipients;
      if (!addresses?.length) {
        const parsed = await parseMime(await this.storage.download(stageKey));
        addresses = [...parsed.to, ...parsed.cc, ...parsed.bcc].map(({ address }) => address);
      }
      const recipients = [...new Set(addresses.map((address) => address.trim().toLowerCase()).filter(Boolean))];
      if (!recipients.length) return;
      const providerScope = isDefaultConnection
        ? or(eq(inboxes.inboundProviderId, connectionId), isNull(inboxes.inboundProviderId))
        : eq(inboxes.inboundProviderId, connectionId);
      let targets = await this.db.selectDistinct({ id: inboxes.id }).from(inboxes)
        .leftJoin(inboxAliases, and(eq(inboxAliases.organizationId, inboxes.organizationId),
          eq(inboxAliases.inboxId, inboxes.id), eq(inboxAliases.active, true)))
        .where(and(
          eq(inboxes.organizationId, organizationId),
          providerScope,
          eq(inboxes.active, true),
          or(inArray(sql`lower(${inboxes.email})`, recipients), inArray(sql`lower(${inboxAliases.email})`, recipients)),
        ));
      if (targets.length === 0) {
        targets = await this.db.select({ id: inboxes.id }).from(inboxes).where(and(
          eq(inboxes.organizationId, organizationId),
          providerScope,
          eq(inboxes.active, true),
          eq(inboxes.isCatchAll, true),
        )).limit(1);
      }
      for (const { id } of targets) {
        await this.messages.ingest({
          inboxId: id, providerConnectionId: connectionId, providerMessageKey: message.key,
          envelopeSender: message.sender, originalRaw: message.originalRaw,
          raw: await this.storage.download(stageKey),
        });
      }
    } finally {
      await this.storage.delete(stageKey).catch(() => {
        console.error(JSON.stringify({ event: "inbound_stage_cleanup_failed" }));
      });
    }
  }
}
