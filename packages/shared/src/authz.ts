import { z } from "zod";

export const API_KEY_PREFIX = "oai_";

export const orgRoleSchema = z.enum(["owner", "admin", "member", "viewer"]);
export const inboxPermissionSchema = z.enum(["read", "send", "manage"]);
export const scopeSchema = z.enum([
  "inboxes:read", "inboxes:manage", "messages:read", "messages:send",
  "drafts:manage", "attachments:read", "labels:manage",
  "events:read", "events:manage", "metrics:read", "organizations:read",
  "organizations:manage", "providers:manage", "domains:manage", "setup:manage",
]);
export type OrgRole = z.infer<typeof orgRoleSchema>;
export type InboxPermission = z.infer<typeof inboxPermissionSchema>;
export type Scope = z.infer<typeof scopeSchema>;

export const actorContextSchema = z.object({
  credential: z.enum(["session", "apiKey", "oauth"]),
  userId: z.string().min(1).nullable(),
  organizationId: z.string().min(1).optional(),
  inboxIds: z.array(z.string().min(1)).optional(),
  audiences: z.array(z.string().min(1)).optional(),
  scopes: z.array(scopeSchema),
  credentialId: z.string().min(1).optional(),
});
export type ActorContext = z.infer<typeof actorContextSchema>;
