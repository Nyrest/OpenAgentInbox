import { paginationSchema } from "@openagentinbox/shared";
import { z } from "zod";
import { mailIdSchema } from "./mail-input";

const timestamp = z.iso.datetime({ offset: true });
const eventType = z.string().max(128).regex(/^[a-z][a-z\d]*(?:[._][a-z][a-z\d]*)+$/);
const organization = z.strictObject({ organizationId: mailIdSchema });
const inboxScope = organization.extend({ inboxId: mailIdSchema.optional() });

export const subscriptionListSchema = inboxScope.extend(paginationSchema.shape);
export const eventListSchema = subscriptionListSchema.extend({
  from: timestamp.optional(), to: timestamp.optional(), eventTypes: z.array(eventType).min(1).max(50).optional(),
}).refine(({ from, to }) => !from || !to || Date.parse(from) <= Date.parse(to));
export const createSubscriptionSchema = inboxScope.extend({
  eventTypes: z.array(eventType).min(1).max(50),
  targetUrl: z.url().max(2048),
  expiresAt: timestamp,
  labelIds: z.array(mailIdSchema).min(1).max(50).optional(),
});
export const subscriptionLocatorSchema = organization.extend({ subscriptionId: mailIdSchema });
export const renewSubscriptionSchema = subscriptionLocatorSchema.extend({ expiresAt: timestamp });
export const webhookDeliveryListSchema = subscriptionLocatorSchema.extend(paginationSchema.shape);

const legacyTypes: Record<string, string> = {
  "submission.accepted": "message.sent",
  "message.scheduled": "draft.scheduled",
  "delivery.delivered": "message.delivered",
  "delivery.bounced": "message.bounced",
  "delivery.complained": "message.complained",
};
export function canonicalEventType(value: string): string {
  return Object.hasOwn(legacyTypes, value) ? legacyTypes[value]! : value;
}

export function eventTypeVariants(value: string): string[] {
  const canonical = canonicalEventType(value);
  return [canonical, ...Object.keys(legacyTypes).filter((legacy) => legacyTypes[legacy] === canonical)];
}
