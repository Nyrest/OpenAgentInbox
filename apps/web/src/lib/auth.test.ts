import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { PGlite } from '@electric-sql/pglite'
import { authenticateMachine, transportErrorResponse } from '@openagentinbox/api-mcp/auth'
import { AuthzService } from '@openagentinbox/core'
import { apikey, createDbClient, inboxes, oauthClient, oauthClientResource, oauthConsent, runMigrations, user } from '@openagentinbox/db'
import { ForbiddenError, NotFoundError, UnauthorizedError } from '@openagentinbox/shared'
import { eq } from 'drizzle-orm'
import { issueOrganizationApiKey } from './api-keys.server'
import { createAuth, type Auth } from './auth'
import { API_KEY_CONFIG_ID, API_KEY_PERMISSIONS_NAMESPACE } from './auth-constants'
import { createCredentialVerifier } from './credentials.server'
import { revokeAccountOAuthGrant } from './oauth-grants.server'

const origin = 'http://localhost:3000'
const environment = {
  BETTER_AUTH_URL: origin,
  BETTER_AUTH_SECRET: 'auth-test-secret-d185a5aa-cotton-tangerine',
  AUTH_ALLOW_SIGNUP: 'true',
}
const password = 'auth-test-signed-in-password'
let connection: ReturnType<typeof createDbClient>
let auth: Auth

beforeAll(async () => {
  connection = createDbClient({ pglite: new PGlite() })
  await runMigrations(connection.db)
  auth = createAuth(connection.db, environment)
})

afterAll(async () => {
  await connection?.close()
})

function authPost(auth: Auth, path: string, data: Record<string, unknown>, headers?: Headers) {
  const requestHeaders = new Headers(headers)
  requestHeaders.set('content-type', 'application/json')
  requestHeaders.set('origin', origin)
  return auth.handler(new Request(`${origin}/api/auth/${path}`, {
    method: 'POST',
    body: JSON.stringify(data),
    headers: requestHeaders,
  }))
}

async function createIdentity(name: string) {
  const email = `${name}@example.test`
  const signup = await authPost(auth, 'sign-up/email', { name, email, password })
  expect(signup.status).toBe(200)
  const response = await authPost(auth, 'sign-in/email', { email, password })
  expect(response.status).toBe(200)
  const cookies = response.headers.getSetCookie().map((cookie) => cookie.split(';', 1)[0]).join('; ')
  const headers = new Headers({ cookie: cookies })
  const session = await auth.api.getSession({ headers })
  if (!session) throw new Error('Sign-in did not establish a session')
  return { headers, userId: session.user.id }
}

describe('Better Auth with Drizzle PostgreSQL schema', () => {
  test('serves sign-up and sign-in, verifies a session, and creates an organization', async () => {
    const identity = await createIdentity('first-owner')
    const verifier = createCredentialVerifier(auth)
    expect((await verifier.verifySession(identity.headers))?.userId).toBe(identity.userId)
    expect(await verifier.verifySession(new Headers())).toBeNull()

    const organization = await auth.api.createOrganization({
      headers: identity.headers,
      body: { name: 'Test Organization', slug: 'test-organization' },
    })
    expect(organization).toMatchObject({ slug: 'test-organization' })
    expect(await auth.api.listOrganizations({ headers: identity.headers })).toEqual([
      expect.objectContaining({ slug: 'test-organization' }),
    ])
    expect((await authPost(auth, 'organization/create', {
      name: 'Bypass', slug: 'bypass',
    }, identity.headers)).status).toBe(404)
    expect((await authPost(auth, 'admin/create-user', {
      name: 'Bypass', email: 'bypass@example.test', password,
    }, identity.headers)).status).toBe(404)
  })

  test('disables public enrollment unless it is explicitly enabled', async () => {
    const closedAuth = createAuth(connection.db, { ...environment, AUTH_ALLOW_SIGNUP: 'false' })
    const response = await authPost(closedAuth, 'sign-up/email', {
      name: 'Blocked', email: 'blocked@example.test', password,
    })
    expect(response.status).toBeGreaterThanOrEqual(400)
  })

  test('hashes organization keys, enforces ownership, verifies scopes and tracks usage', async () => {
    const owner = await createIdentity('key-owner')
    const stranger = await createIdentity('other-user')
    const organization = await auth.api.createOrganization({
      headers: owner.headers,
      body: { name: 'API Keys', slug: 'api-keys-test' },
    })
    if (!organization) throw new Error('Organization creation returned no result')
    const body = {
      configId: API_KEY_CONFIG_ID,
      organizationId: organization.id,
      name: 'automation',
    }
    expect((await authPost(auth, 'api-key/create', body, stranger.headers)).status).toBe(403)
    await auth.api.addMember({ body: { userId: stranger.userId, organizationId: organization.id, role: 'member' } })
    expect((await authPost(auth, 'api-key/create', body, stranger.headers)).status).toBe(403)
    expect((await authPost(auth, 'api-key/create', {
      ...body, permissions: { [API_KEY_PERMISSIONS_NAMESPACE]: ['messages:read'] },
    }, owner.headers)).status).toBe(400)

    const otherOrganization = await auth.api.createOrganization({
      headers: stranger.headers,
      body: { name: 'Other API Keys', slug: 'other-api-keys-test' },
    })
    if (!otherOrganization) throw new Error('Organization creation returned no result')
    await connection.db.insert(inboxes).values([
      { id: 'allowed-inbox', email: 'own@example.test', organizationId: organization.id },
      { id: 'other-inbox', email: 'other@example.test', organizationId: otherOrganization.id },
    ])
    const verifier = createCredentialVerifier(auth)
    const authz = new AuthzService(connection.db, verifier)
    const dependencies = { db: connection.db, auth, authz }
    const ownerActor = await authz.requireSession(owner.headers)
    const memberActor = await authz.requireSession(stranger.headers)
    const keyInput = {
      organizationId: organization.id,
      name: 'automation',
      scopes: ['messages:read' as const],
      inboxIds: ['allowed-inbox'],
    }
    await expect(issueOrganizationApiKey(dependencies, memberActor, keyInput)).rejects.toBeInstanceOf(ForbiddenError)
    await expect(issueOrganizationApiKey(dependencies, ownerActor, {
      ...keyInput, inboxIds: ['other-inbox'],
    })).rejects.toBeInstanceOf(ForbiddenError)
    const issued = await issueOrganizationApiKey(dependencies, ownerActor, keyInput)
    expect((await authPost(auth, 'api-key/update', {
      configId: API_KEY_CONFIG_ID, keyId: issued.id, metadata: {},
    }, stranger.headers)).status).toBe(403)
    const [stored] = await connection.db.select().from(apikey).where(eq(apikey.id, issued.id))
    expect(issued.key.startsWith('oai_')).toBe(true)
    expect(stored?.key).toBeTruthy()
    expect(stored?.key).not.toBe(issued.key)
    expect(stored?.key).not.toContain(issued.key)

    expect(await verifier.verifyApiKey(issued.key)).toEqual({
      organizationId: organization.id,
      scopes: ['messages:read'],
      inboxIds: ['allowed-inbox'],
      credentialId: issued.id,
    })
    expect(await verifier.verifyApiKey(`${issued.key}tampered`)).toBeNull()
    const [used] = await connection.db.select().from(apikey).where(eq(apikey.id, issued.id))
    expect(used?.requestCount).toBe(1)
    const resourceUrl = `${origin}/api/v1`
    const authenticateKey = () => authenticateMachine(new Request(`${resourceUrl}/inboxes`, {
      headers: { Authorization: `Bearer ${issued.key}` },
    }), authz, undefined, { resourceUrl })
    expect(await authenticateKey()).toMatchObject({ credential: 'apiKey', credentialId: issued.id })
    await connection.db.update(apikey).set({ rateLimitMax: 2 }).where(eq(apikey.id, issued.id))
    const throttled = await authenticateKey().then(() => null, transportErrorResponse)
    expect(throttled?.status).toBe(429)
    expect(Number(throttled?.headers.get('retry-after'))).toBeGreaterThan(0)
    await auth.api.deleteApiKey({ headers: owner.headers, body: { configId: API_KEY_CONFIG_ID, keyId: issued.id } })
    expect(await verifier.verifyApiKey(issued.key)).toBeNull()
  })

  test('verifies S256 PKCE, signed consent, resource-bound OAuth and grant revocation', async () => {
    const identity = await createIdentity('oauth-user')
    const clientId = 'oauth-test-public-client'
    const redirectUri = 'https://client.example.test/callback'
    const resource = `${origin}/mcp`
    const managedClient = { redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' as const, require_pkce: true }
    await expect(auth.api.adminCreateOAuthClient({ headers: identity.headers, body: managedClient }))
      .rejects.toMatchObject({ status: 'UNAUTHORIZED' })
    const operator = await createIdentity('oauth-operator')
    await connection.db.update(user).set({ role: 'admin' }).where(eq(user.id, operator.userId))
    expect(await auth.api.adminCreateOAuthClient({ headers: operator.headers, body: managedClient }))
      .toMatchObject({ token_endpoint_auth_method: 'none', require_pkce: true })
    const metadata = await auth.handler(new Request(`${origin}/.well-known/oauth-authorization-server/api/auth`))
    expect(metadata.status).toBe(200)
    expect(await metadata.json()).toMatchObject({
      issuer: `${origin}/api/auth`,
      code_challenge_methods_supported: ['S256'],
    })

    await connection.db.insert(oauthClient).values({
      id: randomUUID(), clientId, redirectUris: [redirectUri], skipConsent: false,
      tokenEndpointAuthMethod: 'none', grantTypes: ['authorization_code'],
      requirePKCE: true, scopes: ['messages:read', 'events:read'],
    })
    await connection.db.insert(oauthClientResource).values({ id: randomUUID(), clientId, resourceId: resource })

    const query = new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
      scope: 'messages:read events:read', resource, state: 'oauth-test-state',
    })
    const authorize = () => auth.handler(new Request(`${origin}/api/auth/oauth2/authorize?${query}`, {
      headers: identity.headers,
    }))
    const noPkce = await authorize()
    expect(noPkce.headers.get('location')).toContain('error=')

    const verifier = randomBytes(32).toString('base64url')
    query.set('code_challenge_method', 'S256')
    query.set('code_challenge', createHash('sha256').update(verifier).digest('base64url'))
    const authorization = await authorize()
    const redirect = authorization.headers.get('location')
    if (!redirect) throw new Error(`OAuth authorize returned ${authorization.status}`)
    const consentUrl = new URL(redirect, origin)
    expect(consentUrl.pathname).toBe('/oauth/consent')
    const oauthQuery = consentUrl.search.slice(1)
    await expect(auth.api.oauth2Consent({
      headers: identity.headers, body: { accept: true, oauth_query: `${oauthQuery}&scope=inboxes:manage` },
    })).rejects.toThrow()
    const consent = await auth.api.oauth2Consent({
      headers: identity.headers, body: { accept: true, scope: 'messages:read', oauth_query: oauthQuery },
    })
    const callback = new URL(consent.url)
    expect(callback.origin + callback.pathname).toBe(redirectUri)
    expect(callback.searchParams.get('state')).toBe('oauth-test-state')
    const code = callback.searchParams.get('code')
    if (!code) throw new Error('OAuth consent did not authorize the client')

    const tokenResponse = await auth.handler(new Request(`${origin}/api/auth/oauth2/token`, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'authorization_code', client_id: clientId, redirect_uri: redirectUri,
        code, code_verifier: verifier, resource,
      }),
    }))
    expect(tokenResponse.status).toBe(200)
    const { access_token: token } = await tokenResponse.json() as { access_token: string }
    const credentials = createCredentialVerifier(auth)
    expect(await credentials.verifyOAuthToken(token)).toMatchObject({
      userId: identity.userId,
      scopes: ['messages:read'],
      audiences: [resource],
    })
    expect(await credentials.verifyOAuthToken(`${token}tampered`)).toBeNull()
    const authz = new AuthzService(connection.db, credentials)
    const request = new Request(resource, { headers: { Authorization: `Bearer ${token}` } })
    expect(await authenticateMachine(request, authz, undefined, { resourceUrl: resource })).toMatchObject({
      credential: 'oauth', scopes: ['messages:read'], userId: identity.userId,
    })
    await expect(authenticateMachine(request, authz, undefined, { resourceUrl: `${origin}/api/v1` }))
      .rejects.toBeInstanceOf(UnauthorizedError)
    const [grant] = await connection.db.select().from(oauthConsent).where(eq(oauthConsent.clientId, clientId))
    if (!grant) throw new Error('OAuth consent was not persisted')
    expect(grant).toMatchObject({ userId: identity.userId, scopes: ['messages:read'], resources: [resource] })
    const stranger = await createIdentity('oauth-stranger')
    await expect(revokeAccountOAuthGrant(connection.db, authz, await authz.requireSession(stranger.headers), grant.id))
      .rejects.toBeInstanceOf(NotFoundError)
    expect(await revokeAccountOAuthGrant(connection.db, authz, await authz.requireSession(identity.headers), grant.id))
      .toEqual({ revoked: true })
    await expect(authenticateMachine(request, authz, undefined, { resourceUrl: resource })).rejects.toBeInstanceOf(UnauthorizedError)
  })
})
