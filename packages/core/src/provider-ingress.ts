import { domains, inboxAliases, inboxes, providerConnections, type Db } from "@openagentinbox/db";
import { limitMimeSource, parseMime } from "@openagentinbox/mail-engine";
import { createProviderWebhook, type InboundMessage } from "@openagentinbox/providers";
import { NotFoundError, ValidationError } from "@openagentinbox/shared";
import { INBOUND_STAGING_PREFIX, type AttachmentStorage } from "@openagentinbox/storage";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { MessageService } from "./message-service";
import type { ProviderService } from "./provider-service";

export class ProviderIngressService {
  constructor(
    private readonly db: Db,
    private readonly storage: AttachmentStorage,
    private readonly providers: ProviderService,
    private readonly messages: MessageService,
  ) {}

  async receive(providerId: string, request: Request): Promise<void> {
    const [connection] = await this.db.select({
      organizationId: providerConnections.organizationId,
    }).from(providerConnections).where(and(
      eq(providerConnections.id, providerId), eq(providerConnections.enabled, true), isNull(providerConnections.archivedAt),
    ));
    if (!connection) throw new NotFoundError();

    const { organizationId } = connection;
    const settings = await this.providers.readConnectionSettings(organizationId, providerId);
    if (!settings.enabled) throw new NotFoundError();
    const adapter = createProviderWebhook(settings.driver, settings.fields);
    if (!adapter) throw new NotFoundError();
    const result = await adapter.handleWebhook(request);
    if (result.messages.length && !settings.capabilities.receive) {
      throw new ValidationError("Provider does not support receiving mail");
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
      const recipients = [...new Set(addresses.map((address) => address.trim().toLowerCase()).filter(Boolean))];
      const targets = await this.findTargets(organizationId, providerId, recipients);
      for (const [inboxId, route] of targets) {
        const raw = await this.storage.download(stageKey);
        try {
          await this.messages.ingest({
            organizationId, inboxId, route, providerConnectionId: providerId, providerMessageKey: message.key,
            envelopeSender: message.sender, originalRaw: message.originalRaw, raw,
          });
        } catch (error) {
          if (!raw.locked) await raw.cancel().catch(() => {});
          if (!(error instanceof NotFoundError)) throw error;
          // The route changed between target lookup and the ingestion transaction.
          console.warn(JSON.stringify({ event: "inbound_unroutable", organizationId, providerId, count: 1 }));
        }
      }
    } finally {
      await this.storage.delete(stageKey).catch(() => {
        console.error(JSON.stringify({ event: "inbound_stage_cleanup_failed" }));
      });
    }
  }

  private async findTargets(organizationId: string, providerId: string, recipients: string[]) {
    const domainOf = (recipient: string) => recipient.slice(recipient.lastIndexOf("@") + 1);
    const names = [...new Set(recipients.filter((recipient) => recipient.includes("@")).map(domainOf))];
    const served = names.length ? await this.db.select({ id: domains.id, name: sql<string>`lower(${domains.name})` })
      .from(domains).where(and(
        eq(domains.organizationId, organizationId), eq(domains.status, "verified"),
        eq(domains.receiveProviderId, providerId), inArray(sql`lower(${domains.name})`, names),
      )) : [];
    const targets = new Map<string, { domainId: string; recipient: string }>();
    let unroutable = recipients.length === 0 ? 1 : 0;
    if (served.length) {
      const domainIds = served.map(({ id }) => id);
      const [direct, aliases] = await Promise.all([
        this.db.select({ inboxId: inboxes.id, domainId: inboxes.domainId, email: inboxes.email, catchAll: inboxes.isCatchAll })
          .from(inboxes).where(and(
            eq(inboxes.organizationId, organizationId), eq(inboxes.active, true), inArray(inboxes.domainId, domainIds),
            or(eq(inboxes.isCatchAll, true), inArray(sql`lower(${inboxes.email})`, recipients)),
          )),
        this.db.select({ inboxId: inboxAliases.inboxId, domainId: inboxAliases.domainId, email: inboxAliases.email })
          .from(inboxAliases).innerJoin(inboxes, and(
            eq(inboxes.organizationId, inboxAliases.organizationId), eq(inboxes.id, inboxAliases.inboxId), eq(inboxes.active, true),
          )).innerJoin(domains, and(
            eq(domains.organizationId, inboxes.organizationId), eq(domains.id, inboxes.domainId), eq(domains.status, "verified"),
          )).where(and(
            eq(inboxAliases.organizationId, organizationId), eq(inboxAliases.active, true),
            inArray(inboxAliases.domainId, domainIds), inArray(sql`lower(${inboxAliases.email})`, recipients),
          )),
      ]);
      const byName = new Map(served.map(({ id, name }) => [name, id]));
      const exact = new Map([...direct, ...aliases].map((target) => [target.email.toLowerCase(), target]));
      const catchAll = new Map(direct.filter((target) => target.catchAll).map((target) => [target.domainId, target]));
      for (const recipient of recipients) {
        const domainId = recipient.includes("@") ? byName.get(domainOf(recipient)) : undefined;
        const match = exact.get(recipient);
        const target = domainId && (match?.domainId === domainId ? match : catchAll.get(domainId));
        if (target && domainId) targets.set(target.inboxId, { domainId, recipient });
        else unroutable++;
      }
    } else {
      unroutable += recipients.length;
    }
    if (unroutable) console.warn(JSON.stringify({ event: "inbound_unroutable", organizationId, providerId, count: unroutable }));
    return targets;
  }
}
