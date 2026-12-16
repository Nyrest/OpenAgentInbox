import { deliveryEvents, domainDnsRecords, domains, inboxes, messages, outboundAttempts, providerConnections, type Db } from "@openagentinbox/db";
import { ForbiddenError, NotFoundError, ValidationError, type ActorContext } from "@openagentinbox/shared";
import { and, desc, eq, gt, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import type { AuthzService } from "./authz";
import { mailAddressSchema, mailIdSchema, parseMailInput } from "./mail-input";
import type { MessageService } from "./message-service";
import { deliveryIssue, type DeliveryIssue } from "./outbound-mail";

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const subjectFor = (token: string) => `OpenAgentInbox delivery test ${token}`;
const managers = ["owner", "admin"] as const;

export const startDeliveryTestInputSchema = z.strictObject({
  inboxId: mailIdSchema,
  to: mailAddressSchema.shape.address.optional(),
});
export const deliveryTestStatusInputSchema = z.strictObject({
  inboxId: mailIdSchema,
  token: z.string().regex(/^[A-Z2-7]{10}$/),
});
export type StartDeliveryTestInput = z.input<typeof startDeliveryTestInputSchema>;
export type DeliveryTestStatusInput = z.input<typeof deliveryTestStatusInputSchema>;
export type DeliveryTestStart = { token: string; to: string; mode: "loopback" | "outbound" };
export type DeliveryTestStatus = {
  sent: "queued" | "accepted" | "delivered" | "bounced" | "failed" | "unknown";
  responseCode?: string;
  deliveryIssue?: DeliveryIssue;
  received: boolean;
  receivedAt: string | null;
};

export class MailDeliveryTest {
  constructor(
    private readonly db: Db,
    private readonly authz: AuthzService,
    private readonly outbound: Pick<MessageService, "send">,
  ) {}

  async start(actor: ActorContext, organizationId: string, input: StartDeliveryTestInput): Promise<DeliveryTestStart> {
    const { inboxId, to: recipient } = parseMailInput(startDeliveryTestInputSchema, input);
    await this.authz.requireOrganization(actor, organizationId, managers, "domains:manage");
    const access = await this.authz.requireInbox(actor, inboxId, "send", "messages:send");
    if (access.organizationId !== organizationId) throw new ForbiddenError();
    const [inbox] = await this.db.select({ email: inboxes.email, receiving: domains.receiveProviderId })
      .from(inboxes).innerJoin(domains, and(eq(domains.organizationId, inboxes.organizationId), eq(domains.id, inboxes.domainId)))
      .where(and(eq(inboxes.organizationId, organizationId), eq(inboxes.id, inboxId), eq(inboxes.active, true)));
    if (!inbox) throw new NotFoundError();
    const to = recipient ?? (inbox.receiving ? inbox.email : undefined);
    if (!to) throw new ValidationError("A delivery test recipient is required");
    const token = Array.from(crypto.getRandomValues(new Uint8Array(10)), (byte) => alphabet[byte & 31]).join("");
    const subject = subjectFor(token);
    await this.outbound.send(actor, {
      inboxId, to: [{ address: to }], subject, textBody: subject,
      idempotencyKey: `delivery-test:${token}`,
    });
    const mode = inbox.receiving && to.toLowerCase() === inbox.email.toLowerCase() ? "loopback" : "outbound";
    return { token, to, mode };
  }

  async status(actor: ActorContext, organizationId: string, input: DeliveryTestStatusInput): Promise<DeliveryTestStatus> {
    const { inboxId, token } = parseMailInput(deliveryTestStatusInputSchema, input);
    await this.authz.requireOrganization(actor, organizationId, managers, "domains:manage");
    const access = await this.authz.requireInbox(actor, inboxId, "read", "messages:read");
    if (access.organizationId !== organizationId) throw new ForbiddenError();
    const match = and(eq(messages.organizationId, organizationId), eq(messages.inboxId, inboxId), eq(messages.subject, subjectFor(token)));
    const [[outbound], [inbound]] = await Promise.all([
      this.db.select({ id: messages.id, status: messages.status }).from(messages)
        .where(and(match, eq(messages.direction, "outbound"))).orderBy(desc(messages.createdAt), desc(messages.id)).limit(1),
      // A manual receive-only probe has no outbound row. Use ingestion time, never the sender's Date header.
      this.db.select({ receivedAt: messages.createdAt, recordId: domainDnsRecords.id, providerId: providerConnections.id, domainId: domains.id }).from(messages)
        .innerJoin(inboxes, and(eq(inboxes.id, messages.inboxId), eq(inboxes.organizationId, messages.organizationId)))
        .innerJoin(domains, and(eq(domains.id, inboxes.domainId), eq(domains.organizationId, inboxes.organizationId)))
        .innerJoin(providerConnections, and(
          eq(providerConnections.id, domains.receiveProviderId), eq(providerConnections.organizationId, domains.organizationId),
          eq(providerConnections.id, messages.inboundProviderConnectionId),
        ))
        .leftJoin(domainDnsRecords, and(
          eq(domainDnsRecords.domainId, domains.id), eq(domainDnsRecords.type, "TXT"),
          eq(domainDnsRecords.name, sql`'_openagentinbox.' || ${domains.name}`),
        ))
        .where(and(
          match, eq(messages.direction, "inbound"), eq(messages.status, "received"),
          eq(inboxes.active, true), eq(domains.status, "verified"),
          eq(providerConnections.enabled, true), isNull(providerConnections.archivedAt),
          sql`${providerConnections.capabilities}->>'receive' = 'true'`,
          gt(messages.createdAt, sql`greatest(${providerConnections.updatedAt},
            (${domainDnsRecords.details}->>'inboundTestSince')::timestamptz)`),
        )).orderBy(messages.createdAt, messages.id).limit(1),
    ]);
    if (inbound?.recordId) {
      // A concurrent relink, mode switch or credential change invalidates the test before it is saved.
      await this.db.update(domainDnsRecords).set({
        details: sql`${domainDnsRecords.details} || ${JSON.stringify({ inboundVerifiedProvider: inbound.providerId })}::jsonb`,
      }).where(and(
        eq(domainDnsRecords.id, inbound.recordId), eq(domainDnsRecords.domainId, inbound.domainId),
        sql`${domainDnsRecords.details}->>'inboundVerifiedProvider' is distinct from ${inbound.providerId}`,
        sql`coalesce((${domainDnsRecords.details}->>'inboundTestSince')::timestamptz, '-infinity') < ${inbound.receivedAt.toISOString()}::timestamptz`,
        sql`exists (select 1 from ${domains} where ${domains.id} = ${inbound.domainId}
          and ${domains.organizationId} = ${organizationId} and ${domains.receiveProviderId} = ${inbound.providerId})`,
      ));
    }
    let sent: DeliveryTestStatus["sent"] = "unknown";
    let responseCode: string | null = null;
    let issue: DeliveryIssue | undefined;
    if (outbound) {
      const [evidence] = await this.db.select({
        delivery: deliveryEvents.status, status: outboundAttempts.status, responseCode: outboundAttempts.responseCode,
        attemptNumber: outboundAttempts.attemptNumber,
      })
        .from(outboundAttempts).leftJoin(deliveryEvents, and(
          eq(deliveryEvents.outboundAttemptId, outboundAttempts.id), ne(deliveryEvents.status, "complained"),
        )).where(and(
          eq(outboundAttempts.organizationId, organizationId), eq(outboundAttempts.inboxId, inboxId),
          eq(outboundAttempts.messageId, outbound.id),
        )).orderBy(
          sql`coalesce(${deliveryEvents.status} in ('delivered', 'bounced'), false) desc`,
          desc(outboundAttempts.attemptNumber), sql`${deliveryEvents.occurredAt} desc nulls last`,
          sql`(${deliveryEvents.status} <> 'unknown') desc nulls last`, desc(deliveryEvents.createdAt), desc(deliveryEvents.id),
        ).limit(1);
      const delivery = evidence?.delivery;
      const outcome = delivery ?? evidence?.status;
      if (delivery === "delivered" || delivery === "bounced") sent = delivery;
      else if (outcome === "accepted" || (outcome === "deferred" && evidence?.status === "accepted")) sent = "accepted";
      else if (outcome === "failed" || outbound.status === "failed" || outbound.status === "cancelled") sent = "failed";
      else if (outbound.status === "queued" || outbound.status === "sending") sent = "queued";
      if (sent === "failed") responseCode = evidence?.responseCode ?? null;
      if (sent === "queued") issue = deliveryIssue(outbound.status, evidence);
    }
    return {
      sent, ...(issue ? { deliveryIssue: issue } : {}), ...(responseCode ? { responseCode } : {}),
      received: !!inbound, receivedAt: inbound?.receivedAt.toISOString() ?? null,
    };
  }
}
