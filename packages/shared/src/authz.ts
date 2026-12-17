import { z } from "zod";

export const API_KEY_PREFIX = "oai_";

export const orgRoleSchema = z.enum(["owner", "admin", "member", "viewer"]);
export const inboxPermissionSchema = z.enum(["read", "send", "manage"]);
export const scopeSchema = z.enum([
  "inboxes:read", "inboxes:manage", "messages:read", "messages:send",
  "drafts:manage", "attachments:read", "labels:manage",
  "events:read", "events:manage", "automations:read", "automations:manage", "metrics:read", "organizations:read",
  "organizations:manage", "providers:manage", "domains:manage", "setup:manage",
]);
export type OrgRole = z.infer<typeof orgRoleSchema>;
export type InboxPermission = z.infer<typeof inboxPermissionSchema>;
export type Scope = z.infer<typeof scopeSchema>;

export const MAIL_AGENT_SCOPES = [
  "inboxes:read", "inboxes:manage", "messages:read", "messages:send", "drafts:manage",
  "attachments:read", "labels:manage", "events:read", "events:manage", "automations:read", "automations:manage",
] as const satisfies readonly Scope[];

export const MAX_KEY_RESTRICTION_IDS = 100;
const restrictedIds = z.array(z.string().min(1).max(128)).min(1).max(MAX_KEY_RESTRICTION_IDS);
export const apiKeyRestrictionsSchema = z.object({
  domainIds: restrictedIds.nullish(),
  inboxIds: restrictedIds.optional(),
});

export const actorContextSchema = z.object({
  credential: z.enum(["session", "apiKey", "oauth"]),
  userId: z.string().min(1).nullable(),
  organizationId: z.string().min(1).optional(),
  domainIds: restrictedIds.optional(),
  inboxIds: z.array(z.string().min(1)).optional(),
  audiences: z.array(z.string().min(1)).optional(),
  scopes: z.array(scopeSchema),
  credentialId: z.string().min(1).optional(),
});
export type ActorContext = z.infer<typeof actorContextSchema>;
