import {
  createDomainSchema, createInboxSchema, createProviderConnectionSchema, domainDnsRecordsInputSchema, inboxAccessRuleSchema,
  inboxAliasSchema, inboxAutomationRuleSchema, inboxMemberSchema, mailIdSchema, testProviderConnectionSchema,
  updateDomainSchema, updateInboxSchema, updateProviderConnectionSchema,
} from "@openagentinbox/core";
import { inboxPermissionSchema, pageSchema, paginationSchema } from "@openagentinbox/shared";
import { z } from "zod";
import { defineRoute, inboxWrite, orgWrite } from "./route";
import * as schemas from "./schemas";

const inboxGuard = inboxWrite("inboxes:manage");
const orgInboxGuard = orgWrite("inboxes:manage");
const domainGuard = orgWrite("domains:manage");
const providerGuard = orgWrite("providers:manage");
const empty = { status: 204 as const };
const memo = { idempotency: "memo" as const };
const identifiers = z.strictObject({ organizationId: mailIdSchema.optional() });
const inboxListQuery = identifiers.extend({
  cursor: paginationSchema.shape.cursor.describe("Cursor from the previous paginated response."),
  limit: paginationSchema.shape.limit.unwrap().optional().describe("Supply a limit to receive a paginated response."),
});
const alias = z.object({
  id: mailIdSchema, inboxId: mailIdSchema, domainId: mailIdSchema, email: z.email({ pattern: z.regexes.rfc5322Email }),
  active: z.boolean(), createdAt: z.iso.datetime(),
});
const member = z.object({
  id: mailIdSchema, inboxId: mailIdSchema, userId: mailIdSchema, permission: inboxPermissionSchema, createdAt: z.iso.datetime(),
});
const memberSummary = member.pick({ id: true, userId: true, permission: true }).extend({ name: z.string() });
const rule = z.object({ id: mailIdSchema, inboxId: mailIdSchema, createdAt: z.iso.datetime() });
const accessRule = rule.extend({ ...inboxAccessRuleSchema.shape }).extend({ pattern: z.string() });
const automationRule = rule.extend({
  name: z.string(), enabled: z.boolean(), action: z.enum(["forward", "reply", "label", "filter"]),
  conditions: schemas.openObject, options: schemas.openObject, updatedAt: z.iso.datetime(),
});
const zone = z.object({ id: z.string(), name: z.string() }).nullable();
const dnsRecord = z.object({
  id: mailIdSchema, domainId: mailIdSchema, name: z.string(), type: z.string(), value: z.string(),
  status: z.enum(["pending", "verified", "failed"]), details: z.object({ priority: z.number().optional() }),
});
const domainDetail = schemas.domain.extend({ dnsRecords: z.array(dnsRecord) });
const cloudflareRecords = z.strictObject({ records: domainDnsRecordsInputSchema });
const cloudflareResultRecord = z.object({
  name: z.string(), type: z.enum(["MX", "TXT", "CNAME"]), content: z.string(), ttl: z.number().optional(), priority: z.number().optional(),
});
const cloudflarePriorRecord = cloudflareResultRecord.extend({ id: z.string(), modifiedAt: z.string().optional() });
const cloudflareDiff = z.object({
  zoneId: z.string(), changes: z.array(z.discriminatedUnion("action", [
    z.object({ action: z.literal("create"), after: cloudflareResultRecord }),
    z.object({ action: z.literal("update"), before: cloudflarePriorRecord, after: cloudflareResultRecord }),
    z.object({ action: z.literal("delete"), before: cloudflarePriorRecord }),
  ])),
  desiredRecords: z.array(cloudflareResultRecord), requiresConfirmation: z.boolean(),
  confirmationToken: z.string().optional(), expiresAt: z.iso.datetime(),
});

export const adminRoutes = [
  defineRoute({
    method: "get", path: "/inboxes", operationId: "listInboxes", summary: "List authorized inboxes",
    tag: "Inboxes", query: inboxListQuery, response: z.union([z.array(schemas.inbox), pageSchema(schemas.inbox)]),
    handle: ({ services, actor, query }) => {
      if (query.cursor !== undefined || query.limit !== undefined) {
        return services.inboxes.listPage(actor, { ...query, ...paginationSchema.parse(query) });
      }
      return services.inboxes.list(actor, query.organizationId);
    },
  }),
  defineRoute({
    method: "get", path: "/inboxes/{inboxId}", operationId: "getInbox", summary: "Read inbox settings",
    tag: "Inboxes", response: schemas.inbox,
    handle: ({ services, actor, params }) => services.inboxes.get(actor, params.inboxId),
  }),
  defineRoute({
    ...memo, status: 201, method: "post", path: "/organizations/{organizationId}/inboxes",
    operationId: "createInbox", summary: "Create an inbox", tag: "Inboxes",
    guard: orgInboxGuard, body: createInboxSchema, response: schemas.inbox,
    handle: ({ services, actor, params, body }) => services.inboxes.create(actor, params.organizationId, body),
  }),
  defineRoute({
    ...memo, method: "patch", path: "/inboxes/{inboxId}", operationId: "updateInbox", summary: "Update inbox settings",
    tag: "Inboxes", guard: inboxGuard, body: updateInboxSchema, response: schemas.inbox,
    handle: ({ services, actor, params, body }) => services.inboxes.update(actor, params.inboxId, body),
  }),
  defineRoute({
    ...empty, ...memo, method: "delete", path: "/inboxes/{inboxId}", operationId: "deleteInbox",
    summary: "Delete an inbox", tag: "Inboxes", guard: inboxGuard,
    handle: ({ services, actor, params }) => services.inboxes.remove(actor, params.inboxId),
  }),
  defineRoute({
    method: "get", path: "/inboxes/{inboxId}/aliases", operationId: "listInboxAliases", summary: "List inbox aliases",
    tag: "Inboxes", response: z.array(alias),
    handle: ({ services, actor, params }) => services.inboxes.listAliases(actor, params.inboxId),
  }),
  defineRoute({
    ...memo, status: 201, method: "post", path: "/inboxes/{inboxId}/aliases", operationId: "createInboxAlias",
    summary: "Add an inbox alias", tag: "Inboxes", guard: inboxGuard, body: inboxAliasSchema, response: alias,
    handle: ({ services, actor, params, body }) => services.inboxes.addAlias(actor, params.inboxId, body),
  }),
  defineRoute({
    ...empty, ...memo, method: "delete", path: "/inboxes/{inboxId}/aliases/{aliasId}",
    operationId: "deleteInboxAlias", summary: "Remove an inbox alias", tag: "Inboxes", guard: inboxGuard,
    handle: ({ services, actor, params }) => services.inboxes.removeAlias(actor, params.inboxId, params.aliasId),
  }),
  defineRoute({
    method: "get", path: "/inboxes/{inboxId}/members", operationId: "listInboxMembers", summary: "List inbox members",
    tag: "Inboxes", response: z.array(memberSummary),
    handle: ({ services, actor, params }) => services.inboxes.listMembers(actor, params.inboxId),
  }),
  defineRoute({
    ...memo, method: "put", path: "/inboxes/{inboxId}/members/{userId}", operationId: "setInboxMember",
    summary: "Set inbox member permissions", tag: "Inboxes", guard: inboxGuard,
    body: inboxMemberSchema.omit({ userId: true }), response: member,
    handle: ({ services, actor, params, body }) => services.inboxes.setMember(actor, params.inboxId, { ...body, userId: params.userId }),
  }),
  defineRoute({
    ...empty, ...memo, method: "delete", path: "/inboxes/{inboxId}/members/{userId}", operationId: "deleteInboxMember",
    summary: "Remove an inbox member", tag: "Inboxes", guard: inboxGuard,
    handle: ({ services, actor, params }) => services.inboxes.removeMember(actor, params.inboxId, params.userId),
  }),
  defineRoute({
    method: "get", path: "/inboxes/{inboxId}/access-rules", operationId: "listInboxAccessRules",
    summary: "List inbox allow and block rules", tag: "Inboxes", response: z.array(accessRule),
    handle: ({ services, actor, params }) => services.inboxes.listAccessRules(actor, params.inboxId),
  }),
  defineRoute({
    ...memo, status: 201, method: "post", path: "/inboxes/{inboxId}/access-rules", operationId: "createInboxAccessRule",
    summary: "Add an inbox allow or block rule", tag: "Inboxes", guard: inboxGuard,
    body: inboxAccessRuleSchema, response: accessRule,
    handle: ({ services, actor, params, body }) => services.inboxes.addAccessRule(actor, params.inboxId, body),
  }),
  defineRoute({
    ...empty, ...memo, method: "delete", path: "/inboxes/{inboxId}/access-rules/{ruleId}", operationId: "deleteInboxAccessRule",
    summary: "Delete an inbox access rule", tag: "Inboxes", guard: inboxGuard,
    handle: ({ services, actor, params }) => services.inboxes.removeAccessRule(actor, params.inboxId, params.ruleId),
  }),
  defineRoute({
    method: "get", path: "/inboxes/{inboxId}/automation-rules", operationId: "listInboxAutomationRules",
    summary: "List inbox automation rules", tag: "Inboxes", response: z.array(automationRule),
    handle: ({ services, actor, params }) => services.inboxes.listAutomationRules(actor, params.inboxId),
  }),
  defineRoute({
    ...memo, status: 201, method: "post", path: "/inboxes/{inboxId}/automation-rules", operationId: "createInboxAutomationRule",
    summary: "Create an inbox automation rule", tag: "Inboxes", guard: inboxGuard,
    body: inboxAutomationRuleSchema, response: automationRule,
    handle: ({ services, actor, params, body }) => services.inboxes.addAutomationRule(actor, params.inboxId, body),
  }),
  defineRoute({
    ...memo, method: "put", path: "/inboxes/{inboxId}/automation-rules/{ruleId}", operationId: "updateInboxAutomationRule",
    summary: "Replace an inbox automation rule", tag: "Inboxes", guard: inboxGuard,
    body: inboxAutomationRuleSchema, response: automationRule,
    handle: ({ services, actor, params, body }) => services.inboxes.updateAutomationRule(actor, params.inboxId, params.ruleId, body),
  }),
  defineRoute({
    ...empty, ...memo, method: "delete", path: "/inboxes/{inboxId}/automation-rules/{ruleId}", operationId: "deleteInboxAutomationRule",
    summary: "Delete an inbox automation rule", tag: "Inboxes", guard: inboxGuard,
    handle: ({ services, actor, params }) => services.inboxes.removeAutomationRule(actor, params.inboxId, params.ruleId),
  }),
  defineRoute({
    method: "get", path: "/organizations/{organizationId}/providers", operationId: "listProviders",
    summary: "List organization providers", tag: "Providers", response: z.array(schemas.provider),
    handle: ({ services, actor, params }) => services.providers.list(actor, params.organizationId),
  }),
  defineRoute({
    method: "get", path: "/organizations/{organizationId}/providers/{providerId}", operationId: "getProvider",
    summary: "Read a provider connection", tag: "Providers", response: schemas.provider,
    handle: ({ services, actor, params }) => services.providers.get(actor, params.organizationId, params.providerId),
  }),
  defineRoute({
    ...memo, status: 201, method: "post", path: "/organizations/{organizationId}/providers", operationId: "createProvider",
    summary: "Create a provider connection", tag: "Providers", guard: providerGuard,
    body: createProviderConnectionSchema, response: schemas.provider,
    handle: ({ services, actor, params, body }) => services.providers.create(actor, params.organizationId, body),
  }),
  defineRoute({
    ...memo, method: "patch", path: "/organizations/{organizationId}/providers/{providerId}", operationId: "updateProvider",
    summary: "Update a provider connection", tag: "Providers", guard: providerGuard,
    body: updateProviderConnectionSchema, response: schemas.provider,
    handle: ({ services, actor, params, body }) => services.providers.update(actor, params.organizationId, params.providerId, body),
  }),
  defineRoute({
    ...empty, ...memo, method: "delete", path: "/organizations/{organizationId}/providers/{providerId}", operationId: "deleteProvider",
    summary: "Archive a provider connection", tag: "Providers", guard: providerGuard,
    handle: ({ services, actor, params }) => services.providers.remove(actor, params.organizationId, params.providerId),
  }),
  defineRoute({
    method: "post", path: "/organizations/{organizationId}/providers/{providerId}/test", operationId: "testProvider",
    summary: "Test a provider connection", tag: "Providers", body: testProviderConnectionSchema,
    response: z.object({ status: z.enum(["passed", "failed", "unavailable"]) }),
    handle: ({ services, actor, params, body }) => services.providers.testConnection(actor, params.organizationId, body, params.providerId),
  }),
  defineRoute({
    method: "get", path: "/organizations/{organizationId}/domains", operationId: "listDomains",
    summary: "List organization domains", tag: "Domains", response: z.array(schemas.domain),
    handle: ({ services, actor, params }) => services.domains.list(actor, params.organizationId),
  }),
  defineRoute({
    method: "get", path: "/organizations/{organizationId}/domains/{domainId}", operationId: "getDomain",
    summary: "Read domain verification records", tag: "Domains", response: domainDetail,
    handle: ({ services, actor, params }) => services.domains.get(actor, params.organizationId, params.domainId),
  }),
  defineRoute({
    ...memo, status: 201, method: "post", path: "/organizations/{organizationId}/domains", operationId: "createDomain",
    summary: "Register a custom domain", tag: "Domains", guard: domainGuard, body: createDomainSchema, response: domainDetail,
    handle: ({ services, actor, params, body }) => services.domains.create(actor, params.organizationId, body),
  }),
  defineRoute({
    ...memo, method: "patch", path: "/organizations/{organizationId}/domains/{domainId}", operationId: "updateDomain",
    summary: "Update expected domain records", tag: "Domains", guard: domainGuard, body: updateDomainSchema, response: domainDetail,
    handle: ({ services, actor, params, body }) => services.domains.update(actor, params.organizationId, params.domainId, body),
  }),
  defineRoute({
    method: "put", path: "/domains/{domainId}/providers", operationId: "setDomainProviders",
    summary: "Set the domain's receiving and sending providers", tag: "Domains",
    body: schemas.setDomainProviders, response: schemas.domain,
    handle: async ({ services, actor, params, body }) => (await services.domainSetup.link(actor, undefined, params.domainId, {
      receiving: body.receiveProviderId, sending: body.sendProviderId,
    })).domain,
  }),
  defineRoute({
    ...empty, ...memo, method: "delete", path: "/organizations/{organizationId}/domains/{domainId}", operationId: "deleteDomain",
    summary: "Remove a custom domain", tag: "Domains", guard: domainGuard,
    handle: ({ services, actor, params }) => services.domains.remove(actor, params.organizationId, params.domainId),
  }),
  defineRoute({
    ...memo, method: "post", path: "/organizations/{organizationId}/domains/{domainId}/verify", operationId: "verifyDomain",
    summary: "Verify domain ownership and routing records", tag: "Domains", guard: domainGuard,
    response: domainDetail.extend({ observedMx: z.array(z.object({ exchange: z.string(), priority: z.number() })) }),
    handle: ({ services, actor, params }) => services.domains.verify(actor, params.organizationId, params.domainId),
  }),
  defineRoute({
    ...memo, method: "post", path: "/organizations/{organizationId}/domains/{domainId}/cloudflare/detect",
    operationId: "detectCloudflareZone", summary: "Detect a Cloudflare zone", tag: "Domains", guard: domainGuard, response: zone,
    handle: ({ services, actor, params }) => services.domains.detectCloudflareZone(actor, params.organizationId, params.domainId),
  }),
  defineRoute({
    method: "post", path: "/organizations/{organizationId}/domains/{domainId}/cloudflare/preview",
    operationId: "previewCloudflareDns", summary: "Preview Cloudflare DNS changes", tag: "Domains", body: cloudflareRecords,
    response: cloudflareDiff,
    handle: ({ services, actor, params, body }) => services.domains.previewCloudflare(actor, params.organizationId, params.domainId, body.records),
  }),
  defineRoute({
    ...memo, method: "post", path: "/organizations/{organizationId}/domains/{domainId}/cloudflare/apply",
    operationId: "applyCloudflareDns", summary: "Apply reviewed Cloudflare DNS changes", tag: "Domains", guard: domainGuard,
    body: cloudflareRecords.extend({ confirmationToken: z.string().optional(), previewExpiresAt: z.iso.datetime().optional() }),
    response: z.object({ applied: z.number().int() }),
    handle: ({ services, actor, params, body }) => services.domains.applyCloudflare(actor, params.organizationId,
      params.domainId, body.records, body.confirmationToken, body.previewExpiresAt),
  }),
];
