import type { AuthzService } from '@openagentinbox/core'
import { inboxes, type Db } from '@openagentinbox/db'
import { ForbiddenError, scopeSchema, type ActorContext } from '@openagentinbox/shared'
import { and, eq, inArray } from 'drizzle-orm'
import { z } from 'zod'
import type { Auth } from './auth'
import { API_KEY_CONFIG_ID, API_KEY_PERMISSIONS_NAMESPACE } from './auth-constants'

const entityId = z.string().min(1).max(128)
const dayInSeconds = 24 * 60 * 60

export const createOrganizationApiKeySchema = z.strictObject({
  organizationId: entityId,
  name: z.string().trim().min(1).max(100),
  scopes: z.array(scopeSchema).min(1).max(scopeSchema.options.length),
  inboxIds: z.array(entityId).min(1).max(100).optional(),
  expiresIn: z.number().int().min(dayInSeconds).max(365 * dayInSeconds).optional(),
})

type ApiKeyInput = z.output<typeof createOrganizationApiKeySchema>

export async function issueOrganizationApiKey(
  { db, auth, authz }: { db: Db; auth: Auth; authz: AuthzService },
  actor: ActorContext,
  input: ApiKeyInput,
) {
  const account = await authz.requireSessionActor(actor)
  await authz.requireOrganization(actor, input.organizationId, ['owner', 'admin'])

  const inboxIds = input.inboxIds ? [...new Set(input.inboxIds)] : undefined
  if (inboxIds) {
    const allowed = await db.select({ id: inboxes.id }).from(inboxes).where(and(
      eq(inboxes.organizationId, input.organizationId),
      inArray(inboxes.id, inboxIds),
    ))
    if (allowed.length !== inboxIds.length) throw new ForbiddenError()
  }

  const issued = await auth.api.createApiKey({
    body: {
      configId: API_KEY_CONFIG_ID,
      userId: account.id,
      organizationId: input.organizationId,
      name: input.name,
      expiresIn: input.expiresIn,
      permissions: { [API_KEY_PERMISSIONS_NAMESPACE]: [...new Set(input.scopes)] },
      metadata: inboxIds ? { inboxIds } : undefined,
    },
  })
  return { id: issued.id, name: issued.name, key: issued.key, expiresAt: issued.expiresAt }
}
