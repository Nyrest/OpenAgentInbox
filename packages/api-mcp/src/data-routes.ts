import {
  createSubscriptionSchema, eventListSchema, metricsQuerySchema, renewSubscriptionSchema, searchQuerySchema, searchResultSchema,
  subscriptionListSchema, webhookDeliveryListSchema,
} from "@openagentinbox/core";
import { pageSchema } from "@openagentinbox/shared";
import { z } from "zod";
import { booleanQuery } from "./mail-routes";
import { defineRoute, eventWrite } from "./route";
import * as schemas from "./schemas";

const { organizationId: _eventOrg, eventTypes: _eventTypes, ...eventFields } = eventListSchema.shape;
const eventQuery = z.strictObject({
  ...eventFields,
  eventTypes: z.string().min(1).max(6_400).transform((value) => value.split(",")).optional(),
});
const searchQuery = searchQuerySchema.extend({ enhanced_search: booleanQuery.optional() });
const threadSearchResult = searchResultSchema.extend({
  items: z.array(z.object({ thread: schemas.thread, messageId: z.string(), snippet: z.string(), score: z.number() })),
});
const eventGuard = eventWrite();
const subscription = schemas.subscription.extend({ labelIds: z.array(z.string()) });
const delivery = z.object({
  id: z.string(), organizationId: z.string(), eventId: z.string(), subscriptionId: z.string(),
  status: z.enum(["pending", "delivered", "failed"]), attemptCount: z.number().int(),
  nextRetryAt: z.iso.datetime(), responseStatus: z.number().int().nullable(),
  lastError: z.string().nullable(), deliveredAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(),
});

export const dataRoutes = [
  defineRoute({
    method: "get", path: "/search", operationId: "searchMessages",
    summary: "Search messages with messages:read. Attachment text in snippets requires attachments:read.",
    tag: "Search", query: searchQuery, response: searchResultSchema,
    handle: ({ services, actor, query }) => services.search.search(actor, query),
  }),
  defineRoute({
    method: "get", path: "/threads/search", operationId: "searchThreads",
    summary: "Rank threads by best message with messages:read. Attachment text in snippets requires attachments:read.",
    tag: "Search", query: searchQuery, response: threadSearchResult,
    handle: ({ services, actor, query }) => services.search.searchThreads(actor, query),
  }),
  defineRoute({
    method: "get", path: "/organizations/{organizationId}/events", operationId: "listEvents",
    summary: "List metadata-only message and delivery events", tag: "Events", query: eventQuery,
    response: pageSchema(schemas.event),
    handle: ({ services, actor, params, query }) => services.events.listEvents(actor, { ...query, ...params }),
  }),
  defineRoute({
    method: "get", path: "/organizations/{organizationId}/subscriptions", operationId: "listSubscriptions",
    summary: "List webhook subscriptions", tag: "Events", query: subscriptionListSchema.omit({ organizationId: true }),
    response: pageSchema(subscription),
    handle: ({ services, actor, params, query }) => services.events.listSubscriptions(actor, { ...query, ...params }),
  }),
  defineRoute({
    method: "post", path: "/organizations/{organizationId}/subscriptions", operationId: "createSubscription",
    summary: "Create a webhook subscription and receive its signing secret", tag: "Events",
    idempotency: "secret", guard: eventGuard, status: 201, body: createSubscriptionSchema.omit({ organizationId: true }),
    response: subscription.extend({ signingSecret: z.string() }),
    handle: ({ services, actor, params, body }) => services.events.createSubscription(actor, { ...body, ...params }),
  }),
  defineRoute({
    method: "patch", path: "/organizations/{organizationId}/subscriptions/{subscriptionId}", operationId: "renewSubscription",
    summary: "Renew a webhook subscription", tag: "Events", idempotency: "memo", guard: eventGuard, response: subscription,
    body: renewSubscriptionSchema.omit({ organizationId: true, subscriptionId: true }),
    handle: ({ services, actor, params, body }) => services.events.renewSubscription(actor, { ...body, ...params }),
  }),
  defineRoute({
    method: "delete", path: "/organizations/{organizationId}/subscriptions/{subscriptionId}", operationId: "revokeSubscription",
    summary: "Revoke a webhook subscription", tag: "Events", idempotency: "memo", guard: eventGuard, response: subscription,
    handle: ({ services, actor, params }) => services.events.revokeSubscription(actor, params),
  }),
  defineRoute({
    method: "get", path: "/organizations/{organizationId}/subscriptions/{subscriptionId}/deliveries", operationId: "listWebhookDeliveries",
    summary: "List webhook delivery attempts", tag: "Events", query: webhookDeliveryListSchema.omit({ organizationId: true, subscriptionId: true }),
    response: pageSchema(delivery),
    handle: ({ services, actor, params, query }) => services.events.listWebhookDeliveries(actor, { ...query, ...params }),
  }),
  defineRoute({
    method: "get", path: "/organizations/{organizationId}/metrics/overview", operationId: "getMetricsOverview",
    summary: "Read email metrics and comparison totals", tag: "Metrics", query: metricsQuerySchema, response: schemas.metricsSummary,
    handle: ({ services, actor, params, query }) => services.metrics.overview(actor, params.organizationId, query, "summary"),
  }),
  defineRoute({
    method: "get", path: "/organizations/{organizationId}/metrics/timeseries", operationId: "getMetricsTimeseries",
    summary: "Read time-bucketed email metrics", tag: "Metrics", query: metricsQuerySchema, response: schemas.timeSeries,
    handle: ({ services, actor, params, query }) => services.metrics.overview(actor, params.organizationId, query, "series"),
  }),
  defineRoute({
    method: "get", path: "/organizations/{organizationId}/metrics/breakdowns", operationId: "getMetricsBreakdowns",
    summary: "Read metrics grouped by inbox, domain, and provider", tag: "Metrics", query: metricsQuerySchema,
    response: schemas.metricBreakdowns,
    handle: ({ services, actor, params, query }) => services.metrics.overview(actor, params.organizationId, query, "breakdowns"),
  }),
];
