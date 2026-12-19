import { apikey } from '@openagentinbox/db'
import { apiKeyRestrictionsSchema, NotFoundError, scopeSchema } from '@openagentinbox/shared'
import { createServerFn } from '@tanstack/react-start'
import { and, desc, eq } from 'drizzle-orm'
import { z } from 'zod'
import { API_KEY_CONFIG_ID, API_KEY_PERMISSIONS_NAMESPACE } from '../lib/auth-constants'
import { createOrganizationApiKeySchema, issueOrganizationApiKey } from '../lib/api-keys.server'
import { requireWebSession } from './session.server'

const organization = z.strictObject({ organizationId: z.string().min(1).max(128) })
const key = organization.extend({ keyId: z.string().min(1).max(128) })
const managers = ['owner', 'admin'] as const
const fields = {
  id: apikey.id, name: apikey.name, prefix: apikey.prefix, start: apikey.start,
  enabled: apikey.enabled, expiresAt: apikey.expiresAt, createdAt: apikey.createdAt,
  permissions: apikey.permissions, metadata: apikey.metadata,
  requestsInWindow: apikey.requestCount, lastRequest: apikey.lastRequest,
  windowMs: apikey.rateLimitTimeWindow, limit: apikey.rateLimitMax, remaining: apikey.remaining,
}

function keyScope(organizationId: string, keyId?: string) {
  return and(eq(apikey.configId, API_KEY_CONFIG_ID), eq(apikey.referenceId, organizationId),
    keyId ? eq(apikey.id, keyId) : undefined)
}

function decode(value: string | null) {
  try { return value ? JSON.parse(value) as unknown : undefined } catch { return undefined }
}

const permissions = z.record(z.string(), scopeSchema.array())

export const listApiKeys = createServerFn().validator(organization).handler(async ({ data }) => {
  const { actor, authz, db } = await requireWebSession()
  await authz.requireOrganization(actor, data.organizationId, managers)
  // Revoked keys stay in the database for audit but leave the list.
  const rows = await db.select(fields).from(apikey).where(and(keyScope(data.organizationId), eq(apikey.enabled, true))).orderBy(desc(apikey.createdAt), apikey.id)
  return rows.map(({ permissions: stored, metadata: info, ...row }) => {
    const restrictions = apiKeyRestrictionsSchema.safeParse(decode(info)).data
    return {
      ...row, scopes: permissions.safeParse(decode(stored)).data?.[API_KEY_PERMISSIONS_NAMESPACE] ?? [],
      domainIds: restrictions?.domainIds ?? null,
      inboxIds: restrictions?.inboxIds ?? null,
    }
  })
})

export const createScopedApiKey = createServerFn({ method: 'POST' }).validator(createOrganizationApiKeySchema)
  .handler(async ({ data }) => {
    const { actor, db, auth, authz } = await requireWebSession()
    return issueOrganizationApiKey({ db, auth, authz }, actor, data)
  })

export const revokeApiKey = createServerFn({ method: 'POST' }).validator(key).handler(async ({ data }) => {
  const { actor, authz, db } = await requireWebSession()
  await db.transaction(async (tx) => {
    await authz.requireOrganization(actor, data.organizationId, managers, 'organizations:manage', tx)
    const [revoked] = await tx.update(apikey).set({ enabled: false, updatedAt: new Date() })
      .where(keyScope(data.organizationId, data.keyId)).returning({ id: apikey.id })
    if (!revoked) throw new NotFoundError()
  })
  return { revoked: true }
})

export const getApiKeyUsage = createServerFn().validator(key).handler(async ({ data }) => {
  const { actor, authz, db } = await requireWebSession()
  await authz.requireOrganization(actor, data.organizationId, managers)
  const [usage] = await db.select({
    id: apikey.id, requestsInWindow: apikey.requestCount, lastRequest: apikey.lastRequest,
    windowMs: apikey.rateLimitTimeWindow, limit: apikey.rateLimitMax, remaining: apikey.remaining,
  }).from(apikey).where(keyScope(data.organizationId, data.keyId))
  if (!usage) throw new NotFoundError()
  return usage
})
