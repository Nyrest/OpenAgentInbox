import { verifyOAuthQueryParams } from '@better-auth/oauth-provider'
import { oauthClient, oauthConsent } from '@openagentinbox/db'
import { scopeSchema, ValidationError } from '@openagentinbox/shared'
import { createServerFn } from '@tanstack/react-start'
import { desc, eq } from 'drizzle-orm'
import { z } from 'zod'
import { ACCOUNT_SCOPES } from '../lib/auth-constants'
import { revokeAccountOAuthGrant } from '../lib/oauth-grants.server'
import { requireWebSession } from './session.server'

const consentInput = z.strictObject({ oauthQuery: z.string().min(1).max(8192) })
const consentScope = z.union([scopeSchema, z.enum(ACCOUNT_SCOPES)])

export const registerOAuthClient = createServerFn({ method: 'POST' })
  .validator(z.strictObject({
    name: z.string().trim().min(1).max(100),
    redirectUri: z.url().max(2048),
    resource: z.enum(['/mcp', '/api/v1']),
    scopes: z.array(scopeSchema).min(1).max(scopeSchema.options.length),
  }))
  .handler(async ({ data }) => {
    const { actor, auth, authz, request } = await requireWebSession()
    await authz.requirePlatformAdmin(actor)
    const client = await auth.api.adminCreateOAuthClient({
      headers: request.headers,
      body: {
        client_name: data.name,
        redirect_uris: [data.redirectUri],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        scope: [...new Set([...data.scopes, ...ACCOUNT_SCOPES])].join(' '),
        require_pkce: true,
        skip_consent: false,
        resources: [new URL(data.resource, String(auth.options.baseURL)).href],
      },
    })
    return { id: client.client_id }
  })

export const listOAuthClients = createServerFn().handler(async () => {
  const { actor, authz, db } = await requireWebSession()
  const account = await authz.requireSessionActor(actor)
  return db.select({
    id: oauthClient.clientId, name: oauthClient.name, uri: oauthClient.uri,
    redirectUris: oauthClient.redirectUris, scopes: oauthClient.scopes,
    disabled: oauthClient.disabled, createdAt: oauthClient.createdAt,
  }).from(oauthClient).where(eq(oauthClient.userId, account.id)).orderBy(desc(oauthClient.createdAt), oauthClient.clientId)
})

export const listOAuthGrants = createServerFn().handler(async () => {
  const { actor, authz, db } = await requireWebSession()
  const account = await authz.requireSessionActor(actor)
  return db.select({
    id: oauthConsent.id, clientId: oauthConsent.clientId, clientName: oauthClient.name,
    scopes: oauthConsent.scopes, resources: oauthConsent.resources,
    createdAt: oauthConsent.createdAt, updatedAt: oauthConsent.updatedAt,
  }).from(oauthConsent).innerJoin(oauthClient, eq(oauthClient.clientId, oauthConsent.clientId))
    .where(eq(oauthConsent.userId, account.id)).orderBy(desc(oauthConsent.updatedAt), oauthConsent.id)
})

export const getOAuthConsentRequest = createServerFn().validator(consentInput).handler(async ({ data }) => {
  const { auth, request } = await requireWebSession()
  if (!auth.options.secret || !await verifyOAuthQueryParams(data.oauthQuery, auth.options.secret)) {
    throw new ValidationError('Invalid OAuth authorization request')
  }
  const query = new URLSearchParams(data.oauthQuery)
  const clientId = query.get('client_id')
  if (!clientId) throw new ValidationError('OAuth client is required')
  const client = await auth.api.getOAuthClientPublic({ headers: request.headers, query: { client_id: clientId } })
  const scopes = (query.get('scope') ?? '').split(/\s+/).filter(Boolean).flatMap((scope) => {
    const parsed = consentScope.safeParse(scope)
    return parsed.success ? [parsed.data] : []
  })
  return { clientId, clientName: client.client_name ?? clientId, scopes, resources: query.getAll('resource') }
})

export const decideOAuthConsent = createServerFn({ method: 'POST' })
  .validator(consentInput.extend({ accept: z.boolean(), scopes: consentScope.array().min(1).optional() }))
  .handler(async ({ data }) => {
    const { auth, request } = await requireWebSession()
    const result = await auth.api.oauth2Consent({
      headers: request.headers,
      body: { oauth_query: data.oauthQuery, accept: data.accept, scope: data.scopes?.join(' ') },
    })
    return { url: result.url, redirect: result.redirect }
  })

export const revokeOAuthGrant = createServerFn({ method: 'POST' })
  .validator(z.strictObject({ grantId: z.string().min(1).max(128) }))
  .handler(async ({ data }) => {
    const { actor, authz, db } = await requireWebSession()
    return revokeAccountOAuthGrant(db, authz, actor, data.grantId)
  })
