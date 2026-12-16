import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash, randomBytes } from 'node:crypto'
import { PGlite } from '@electric-sql/pglite'
import { authenticateMachine, MachineRateLimiter, transportErrorResponse } from '@openagentinbox/api-mcp/auth'
import { allowSignUpKey, AuthzService, NotificationService, OrganizationService, organizationInvitationToken } from '@openagentinbox/core'
import { apikey, createDbClient, domains, inboxes, invitation, oauthAccessToken, oauthClient, oauthConsent, oauthRefreshToken, platformSettings, runMigrations, user, verification } from '@openagentinbox/db'
import { ForbiddenError, NotFoundError, UnauthorizedError, type ActorContext } from '@openagentinbox/shared'
import { eq } from 'drizzle-orm'
import { createOrganizationApiKeySchema, issueOrganizationApiKey } from './api-keys.server'
import { createAuth, hasPasswordCredential, issuePasswordResetLink, type Auth } from './auth'
import { API_KEY_CONFIG_ID, API_KEY_PERMISSIONS_NAMESPACE } from './auth-constants'
import { createCredentialVerifier } from './credentials.server'
import { revokeAccountOAuthGrant } from './oauth-grants.server'

const origin = 'http://localhost:3000'
const environment = {
  BETTER_AUTH_URL: origin,
  BETTER_AUTH_SECRET: 'auth-test-secret-d185a5aa-cotton-tangerine',
}
const password = 'auth-test-signed-in-password'
let connection: ReturnType<typeof createDbClient>
let auth: Auth

beforeAll(async () => {
  connection = createDbClient({ pglite: new PGlite() })
  await runMigrations(connection.db)
  await connection.db.insert(platformSettings).values({ key: allowSignUpKey, value: true })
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

  test('change-password checks the current password and rotates only when revocation is requested', async () => {
    const { headers, userId } = await createIdentity('password-change')
    const email = 'password-change@example.test'
    expect(await hasPasswordCredential(connection.db, userId)).toBe(true)
    await connection.db.insert(user).values({ id: 'passwordless', name: 'Passwordless', email: 'passwordless@example.test' })
    expect(await hasPasswordCredential(connection.db, 'passwordless')).toBe(false)
    const other = await authPost(auth, 'sign-in/email', { email, password })
    const cookies = (response: Response) => new Headers({
      cookie: response.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; '),
    })
    const otherHeaders = cookies(other)
    const newPassword = 'fresh-password-for-this-account'
    const change = (currentPassword: string, next: string, revokeOtherSessions: boolean) =>
      authPost(auth, 'change-password', { currentPassword, newPassword: next, revokeOtherSessions }, headers)
    const wrong = await change('incorrect-password', newPassword, true)
    expect(wrong.status).toBe(400)
    expect(await wrong.json()).toMatchObject({ code: 'INVALID_PASSWORD' })
    expect((await change(password, newPassword, false)).status).toBe(200)
    expect((await auth.api.getSession({ headers: otherHeaders }))?.user.id).toBe(userId)
    const finalPassword = 'updated-again-with-revocation'
    const changed = await change(newPassword, finalPassword, true)
    expect(changed.status).toBe(200)
    expect((await auth.api.getSession({ headers: cookies(changed) }))?.user.id).toBe(userId)
    expect(await auth.api.getSession({ headers: otherHeaders })).toBeNull()
    expect((await authPost(auth, 'sign-in/email', { email, password: newPassword })).status).toBe(401)
    expect((await authPost(auth, 'sign-in/email', { email, password: finalPassword })).status).toBe(200)
  })

  test('only a platform admin can issue a one-hour, single-use password reset link', async () => {
    const operator = await createIdentity('reset-operator')
    const target = await createIdentity('reset-target')
    const email = 'reset-target@example.test'
    const db = connection.db
    const authz = new AuthzService(db, createCredentialVerifier(auth))
    const services = { auth, authz, db }
    const targetActor = await authz.requireSession(target.headers)
    await expect(issuePasswordResetLink(services, targetActor, target.userId)).rejects.toBeInstanceOf(ForbiddenError)
    expect((await authPost(auth, 'request-password-reset', { email, redirectTo: '/reset-password' })).status).toBe(404)

    await db.update(user).set({ role: 'admin' }).where(eq(user.id, operator.userId))
    const operatorActor = await authz.requireSession(operator.headers)
    const before = Date.now()
    const link = await issuePasswordResetLink(services, operatorActor, target.userId)
    const redirect = await auth.handler(new Request(link))
    expect(redirect.status).toBe(302)
    const destination = new URL(redirect.headers.get('location')!)
    expect(destination.origin).toBe(origin)
    expect(destination.pathname).toBe('/reset-password')
    const token = destination.searchParams.get('token')!
    const [entry] = await db.select().from(verification).where(eq(verification.identifier, `reset-password:${token}`))
    expect(entry?.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 3599_000)
    expect(entry?.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 3600_000)

    const newPassword = 'changed-by-platform-admin'
    expect((await authPost(auth, 'reset-password', { token, newPassword })).status).toBe(200)
    expect((await authPost(auth, 'reset-password', { token, newPassword: password })).status).toBe(400)
    expect((await authPost(auth, 'sign-in/email', { email, password })).status).toBe(401)
    expect((await authPost(auth, 'sign-in/email', { email, password: newPassword })).status).toBe(200)
  })

  test('disables public enrollment unless it is explicitly enabled', async () => {
    await connection.db.delete(platformSettings).where(eq(platformSettings.key, allowSignUpKey))
    try {
      const response = await authPost(auth, 'sign-up/email', {
        name: 'Blocked', email: 'blocked@example.test', password,
      })
      expect(response.status).toBe(403)
      expect(await response.json()).toMatchObject({ message: 'Sign up is disabled' })
    } finally {
      await connection.db.insert(platformSettings).values({ key: allowSignUpKey, value: true })
    }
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
    const managedInvitation = await service.invitationForManager(ownerActor, workspace.id, existing.id)
    const existingToken = organizationInvitationToken(managedInvitation.id, secret)
    await expect(service.invitationPreview(existing.id, secret)).rejects.toBeInstanceOf(NotFoundError)
    const notifications = new NotificationService(connection.db, authz)
    expect((await authz.requireSessionActor(existingActor)).emailVerified).toBe(false)
    expect((await notifications.list(existingActor, { limit: 10 })).items).toEqual([])
    expect(await notifications.unreadCount(existingActor)).toBe(0)
    await expect(service.invitationForRecipient(existingActor, existing.id)).rejects.toBeInstanceOf(NotFoundError)
    await expect(service.acceptSignedInvitation(ownerActor, existingToken, secret)).rejects.toBeInstanceOf(NotFoundError)
    await expect(service.acceptSignedInvitation(existingActor, existing.id, secret)).rejects.toBeInstanceOf(NotFoundError)
    await expect(service.acceptSignedInvitation(existingActor, existingToken, secret)).resolves.toMatchObject({ role: 'viewer' })
    const [verified] = await connection.db.select().from(user).where(eq(user.id, invitee.userId))
    expect(verified?.emailVerified).toBe(true)
    await expect(service.acceptSignedInvitation(existingActor, existingToken, secret)).rejects.toBeInstanceOf(NotFoundError)

    const newEmail = 'invite-new@example.test'
    const newInvite = await service.createInvitation(ownerActor, workspace.id, { email: newEmail, role: 'member' })
    const newToken = organizationInvitationToken(newInvite.id, secret)
    const { password: passwords } = await auth.$context
    const credentials = { name: 'Newly invited', passwordHash: await passwords.hash(password) }
    await connection.db.update(platformSettings).set({ value: false }).where(eq(platformSettings.key, allowSignUpKey))
    try {
      expect((await authPost(auth, 'sign-up/email', { name: credentials.name, email: newEmail, password })).status).toBe(403)
      await expect(service.registerInvitedUser(newToken, secret, credentials)).resolves.toMatchObject({ role: 'member' })
      const [registered] = await connection.db.select().from(user).where(eq(user.email, newEmail))
      expect(registered?.emailVerified).toBe(true)
      expect((await authPost(auth, 'sign-in/email', { email: newEmail, password })).status).toBe(200)
    } finally {
      await connection.db.update(platformSettings).set({ value: true }).where(eq(platformSettings.key, allowSignUpKey))
    }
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

  test('notifies a verified recipient and lets only that recipient retrieve the invitation', async () => {
    const owner = await createIdentity('verified-invite-owner')
    const db = connection.db
    await db.update(user).set({ role: 'admin', emailVerified: true }).where(eq(user.id, owner.userId))
    const email = 'verified-invitee@example.test'
    const { user: invitee } = await auth.api.createUser({
      headers: owner.headers, body: { name: 'Verified invitee', email, password },
    })
    expect(invitee.emailVerified).toBe(true)
    const recipient: ActorContext = { credential: 'session', userId: invitee.id, scopes: [] }
    const authz = new AuthzService(db, createCredentialVerifier(auth))
    const service = new OrganizationService(db, authz)
    const ownerActor = await authz.requireSession(owner.headers)
    const workspace = await service.create(ownerActor, { name: 'Verified Invitations', slug: 'verified-invitations' })
    const invitation = await service.createInvitation(ownerActor, workspace.id, { email, role: 'viewer' })

    await expect(service.invitationForRecipient(recipient, invitation.id)).resolves.toEqual({ id: invitation.id })
    const notifications = new NotificationService(db, authz)
    expect((await notifications.list(recipient, { limit: 10 })).items).toMatchObject([{
      kind: 'organization.invitation', organizationId: workspace.id, readAt: null,
      data: { invitationId: invitation.id, organizationId: workspace.id, organizationName: workspace.name,
        inviterName: 'verified-invite-owner', role: 'viewer' },
    }])
    expect(await notifications.unreadCount(ownerActor)).toBe(0)
    await expect(service.invitationForRecipient(ownerActor, invitation.id)).rejects.toBeInstanceOf(NotFoundError)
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
      { id: 'pending-domain', name: 'pending.test', organizationId: organization.id, status: 'pending' },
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
    await expect(issueOrganizationApiKey(dependencies, ownerActor, {
      ...keyInput, domainIds: ['allowed-domain', 'other-domain'],
    })).rejects.toBeInstanceOf(ForbiddenError)
    await expect(issueOrganizationApiKey(dependencies, ownerActor, {
      ...keyInput, domainIds: ['pending-domain'],
    })).rejects.toBeInstanceOf(ForbiddenError)
    for (const domainIds of [[], Array.from({ length: 101 }, (_, i) => String(i))]) {
      expect(createOrganizationApiKeySchema.safeParse({ ...keyInput, domainIds }).success).toBe(false)
    }
    const scoped = await issueOrganizationApiKey(dependencies, ownerActor, {
      ...keyInput, domainIds: ['allowed-domain', 'pending-domain', 'allowed-domain'],
    })
    const [restricted] = await connection.db.select().from(apikey).where(eq(apikey.id, scoped.id))
    const restrictions = { domainIds: ['allowed-domain', 'pending-domain'], inboxIds: ['allowed-inbox'] }
    expect(JSON.parse(restricted!.metadata!)).toEqual(restrictions)
    const authenticate = () => authz.authenticate(new Headers({ 'x-api-key': scoped.key }))
    expect(await authenticate()).toMatchObject({ ...restrictions, organizationId: organization.id, userId: null })
    await connection.db.update(apikey).set({ metadata: JSON.stringify({ domainIds: [] }) }).where(eq(apikey.id, scoped.id))
    await expect(authenticate()).rejects.toBeInstanceOf(UnauthorizedError)
    await connection.db.update(apikey).set({ metadata: JSON.stringify({ domainIds: null }) }).where(eq(apikey.id, scoped.id))
    expect((await authenticate()).domainIds).toBeUndefined()
    const unrestricted = await issueOrganizationApiKey(dependencies, ownerActor, { ...keyInput, inboxIds: undefined })
    const all = await authz.authenticate(new Headers({ 'x-api-key': unrestricted.key }))
    expect(all.domainIds).toBeUndefined()
    expect(all.inboxIds).toBeUndefined()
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
      domainIds: undefined,
      inboxIds: ['allowed-inbox'],
      credentialId: issued.id,
    })
    expect(await verifier.verifyApiKey(`${issued.key}tampered`)).toBeNull()
    const [used] = await connection.db.select().from(apikey).where(eq(apikey.id, issued.id))
    expect(used?.requestCount).toBe(1)
    const resourceUrl = `${origin}/api/v1`
    const authenticateKey = () => authenticateMachine(new Request(`${resourceUrl}/inboxes`, {
      headers: { Authorization: `Bearer ${issued.key}` },
    }), authz, new MachineRateLimiter(connection.db), { resourceUrl })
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
    expect(await authenticateMachine(request, authz, new MachineRateLimiter(connection.db), { resourceUrl: resource })).toMatchObject({
      credential: 'oauth', scopes: ['messages:read'], userId: identity.userId,
    })
    await expect(authenticateMachine(request, authz, new MachineRateLimiter(connection.db), { resourceUrl: `${origin}/api/v1` }))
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
    await expect(authenticateMachine(request, authz, new MachineRateLimiter(connection.db), { resourceUrl: resource })).rejects.toBeInstanceOf(UnauthorizedError)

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
