import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash, randomBytes } from 'node:crypto'
import { PGlite } from '@electric-sql/pglite'
import { authenticateMachine, transportErrorResponse } from '@openagentinbox/api-mcp/auth'
import { AuthzService, OrganizationService, organizationInvitationToken, type SystemMail } from '@openagentinbox/core'
import { apikey, createDbClient, domains, inboxes, invitation, oauthAccessToken, oauthClient, oauthConsent, oauthRefreshToken, runMigrations, user, verification } from '@openagentinbox/db'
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

    const mail: SystemMail[] = []
    const senderAuth = createAuth(connection.db, environment, async (message) => { mail.push(message) })
    const email = 'first-owner@example.test'
    expect((await authPost(senderAuth, 'request-password-reset', { email })).status).toBe(200)
    expect((await authPost(senderAuth, 'send-verification-email', { email }, identity.headers)).status).toBe(200)
    expect(mail).toMatchObject([
      { to: email, text: expect.stringContaining('/api/auth/reset-password/'), idempotencyKey: expect.stringMatching(/^password-reset:[a-f0-9]{64}$/) },
      { to: email, text: expect.stringContaining('/api/auth/verify-email?'), idempotencyKey: expect.stringMatching(/^email-verification:[a-f0-9]{64}$/) },
    ])
  })

  test('disables public enrollment unless it is explicitly enabled', async () => {
    const closedAuth = createAuth(connection.db, { ...environment, AUTH_ALLOW_SIGNUP: 'false' })
    const response = await authPost(closedAuth, 'sign-up/email', {
      name: 'Blocked', email: 'blocked@example.test', password,
    })
    expect(response.status).toBeGreaterThanOrEqual(400)
  })

  test('lets invited users register or verify their matching account with a one-use recipient link', async () => {
    const owner = await createIdentity('invite-owner')
    const invitee = await createIdentity('invite-existing')
    const authz = new AuthzService(connection.db, createCredentialVerifier(auth))
    const service = new OrganizationService(connection.db, authz)
    const ownerActor = await authz.requireSession(owner.headers)
    const existingActor = await authz.requireSession(invitee.headers)
    const workspace = await service.create(ownerActor, { name: 'Invitations', slug: 'invitation-test' })
    const secret = environment.BETTER_AUTH_SECRET
    const existing = await service.createInvitation(ownerActor, workspace.id, { email: 'invite-existing@example.test', role: 'viewer' })
    const existingToken = organizationInvitationToken(existing.id, secret)
    await expect(service.invitationPreview(existing.id, secret)).rejects.toBeInstanceOf(NotFoundError)
    await expect(service.acceptSignedInvitation(ownerActor, existingToken, secret)).rejects.toBeInstanceOf(NotFoundError)
    await expect(service.acceptInvitation(existingActor, existing.id)).rejects.toBeInstanceOf(ForbiddenError)
    await expect(service.acceptSignedInvitation(existingActor, existingToken, secret)).resolves.toMatchObject({ role: 'viewer' })
    const [verified] = await connection.db.select().from(user).where(eq(user.id, invitee.userId))
    expect(verified?.emailVerified).toBe(true)
    await expect(service.acceptSignedInvitation(existingActor, existingToken, secret)).rejects.toBeInstanceOf(NotFoundError)

    const newEmail = 'invite-new@example.test'
    const newInvite = await service.createInvitation(ownerActor, workspace.id, { email: newEmail, role: 'member' })
    const newToken = organizationInvitationToken(newInvite.id, secret)
    const closedAuth = createAuth(connection.db, { ...environment, AUTH_ALLOW_SIGNUP: 'false' })
    const { password: passwords } = await closedAuth.$context
    const credentials = { name: 'Newly invited', passwordHash: await passwords.hash(password) }
    await expect(service.registerInvitedUser(newToken, secret, credentials)).resolves.toMatchObject({ role: 'member' })
    expect((await authPost(closedAuth, 'sign-in/email', { email: newEmail, password })).status).toBe(200)
    await expect(service.registerInvitedUser(newToken, secret, credentials)).rejects.toBeInstanceOf(NotFoundError)

    const revoked = await service.createInvitation(ownerActor, workspace.id, { email: 'invite-revoked@example.test', role: 'member' })
    await service.revokeInvitation(ownerActor, workspace.id, revoked.id)
    await expect(service.registerInvitedUser(organizationInvitationToken(revoked.id, secret), secret, credentials))
      .rejects.toBeInstanceOf(NotFoundError)
    const expired = await service.createInvitation(ownerActor, workspace.id, { email: 'invite-expired@example.test', role: 'member' })
    await connection.db.update(invitation).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(invitation.id, expired.id))
    await expect(service.registerInvitedUser(organizationInvitationToken(expired.id, secret), secret, credentials))
      .rejects.toBeInstanceOf(NotFoundError)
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
    await connection.db.insert(domains).values([
      { id: 'allowed-domain', name: 'example.test', organizationId: organization.id, status: 'verified' },
      { id: 'other-domain', name: 'other.test', organizationId: otherOrganization.id, status: 'verified' },
    ])
    await connection.db.insert(inboxes).values([
      { id: 'allowed-inbox', domainId: 'allowed-domain', email: 'own@example.test', organizationId: organization.id },
      { id: 'other-inbox', domainId: 'other-domain', email: 'other@other.test', organizationId: otherOrganization.id },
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
    const redirectUri = 'https://client.example.test/callback'
    const resource = `${origin}/mcp`
    const managedClient = {
      redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' as const, require_pkce: true,
      skip_consent: false, scope: 'messages:read events:read', resources: [resource],
    }
    await expect(auth.api.adminCreateOAuthClient({ headers: identity.headers, body: managedClient }))
      .rejects.toMatchObject({ status: 'UNAUTHORIZED' })
    const operator = await createIdentity('oauth-operator')
    await connection.db.update(user).set({ role: 'admin' }).where(eq(user.id, operator.userId))
    const registered = await auth.api.adminCreateOAuthClient({ headers: operator.headers, body: managedClient })
    expect(registered).toMatchObject({ token_endpoint_auth_method: 'none', require_pkce: true })
    const clientId = registered.client_id
    const metadata = await auth.handler(new Request(`${origin}/.well-known/oauth-authorization-server/api/auth`))
    expect(metadata.status).toBe(200)
    expect(await metadata.json()).toMatchObject({
      issuer: `${origin}/api/auth`,
      code_challenge_methods_supported: ['S256'],
    })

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

    const exchange = (code: string) => auth.handler(new Request(`${origin}/api/auth/oauth2/token`, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'authorization_code', client_id: clientId, redirect_uri: redirectUri,
        code, code_verifier: verifier, resource,
      }),
    }))
    const tokenResponse = await exchange(code)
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
    query.set('scope', 'messages:read')
    const pendingAuthorization = await authorize()
    const pendingCode = new URL(pendingAuthorization.headers.get('location') ?? '', origin).searchParams.get('code')
    if (!pendingCode) throw new Error('Existing OAuth consent did not authorize the client')
    const actor = await authz.requireSession(identity.headers)
    expect(await revokeAccountOAuthGrant(connection.db, authz, actor, grant.id))
      .toEqual({ revoked: true })
    const pendingCodes = await connection.db.select().from(verification)
    expect(pendingCodes.some((row) => row.value.includes('"type":"authorization_code"'))).toBe(false)
    const rejected = await exchange(pendingCode)
    expect(rejected.status).toBe(400)
    expect(await rejected.json()).toMatchObject({ error: 'invalid_grant' })
    await expect(authenticateMachine(request, authz, undefined, { resourceUrl: resource })).rejects.toBeInstanceOf(UnauthorizedError)

    const next = await authorize()
    const nextConsent = new URL(next.headers.get('location') ?? '', origin)
    const reauthorized = await auth.api.oauth2Consent({
      headers: identity.headers, body: { accept: true, oauth_query: nextConsent.search.slice(1) },
    })
    const racingCode = new URL(reauthorized.url).searchParams.get('code')
    if (!racingCode) throw new Error('OAuth reauthorization did not produce a code')
    const [renewed] = await connection.db.select().from(oauthConsent).where(eq(oauthConsent.clientId, clientId))
    if (!renewed) throw new Error('OAuth consent was not renewed')
    const [raceResult] = await Promise.all([exchange(racingCode), revokeAccountOAuthGrant(connection.db, authz, actor, renewed.id)])
    if (raceResult.ok) {
      const { access_token } = await raceResult.json() as { access_token: string }
      expect(await credentials.verifyOAuthToken(access_token)).toBeNull()
    } else {
      expect(raceResult.status).toBe(400)
      expect(await raceResult.json()).toMatchObject({ error: 'invalid_grant' })
    }

    // The issuance guard also blocks a code that remains stored after an out-of-band consent deletion.
    await connection.db.update(oauthClient).set({
      scopes: ['messages:read', 'offline_access'], grantTypes: ['authorization_code', 'refresh_token'],
    }).where(eq(oauthClient.clientId, clientId))
    query.set('scope', 'messages:read offline_access')
    const newAuthorization = await authorize()
    const newConsent = new URL(newAuthorization.headers.get('location') ?? '', origin)
    const newGrant = await auth.api.oauth2Consent({
      headers: identity.headers, body: { accept: true, oauth_query: newConsent.search.slice(1) },
    })
    const orphanedCode = new URL(newGrant.url).searchParams.get('code')
    if (!orphanedCode) throw new Error('OAuth reauthorization did not produce a code')
    const listTokens = async () => Promise.all([
      connection.db.select({ id: oauthAccessToken.id }).from(oauthAccessToken).where(eq(oauthAccessToken.clientId, clientId)),
      connection.db.select({ id: oauthRefreshToken.id }).from(oauthRefreshToken).where(eq(oauthRefreshToken.clientId, clientId)),
    ])
    const tokensBefore = await listTokens()
    await connection.db.delete(oauthConsent).where(eq(oauthConsent.clientId, clientId))
    const orphaned = await exchange(orphanedCode)
    expect(orphaned.status).toBe(400)
    expect(await orphaned.json()).toMatchObject({ error: 'invalid_grant' })
    expect(await listTokens()).toEqual(tokensBefore)
  })
})
