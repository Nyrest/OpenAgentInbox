import { AsyncLocalStorage } from 'node:async_hooks'
import { apiKey } from '@better-auth/api-key'
import { i18n } from '@better-auth/i18n'
import { getOAuthProviderApi, oauthProvider, type OAuthOptions } from '@better-auth/oauth-provider'
import { passkey } from '@better-auth/passkey'
import { allowSignUpKey, type AuthzService } from '@openagentinbox/core'
import { account, oauthClient, oauthClientResource, oauthConsent, platformSettings, schema, user, type Db } from '@openagentinbox/db'
import { LOCALE_COOKIE_NAME } from '@openagentinbox/i18n'
import { API_KEY_PREFIX, NotFoundError, scopeSchema, type ActorContext, type ServerEnv } from '@openagentinbox/shared'
import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { APIError, createAuthEndpoint, createAuthMiddleware, isAPIError } from 'better-auth/api'
import { admin, lastLoginMethod, organization, twoFactor } from 'better-auth/plugins'
import { and, eq, isNotNull, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { ACCOUNT_SCOPES, API_KEY_CONFIG_ID, CLIENT_IP_HEADER, PASSWORD_LIMITS } from './auth-constants'
import { useOAuthGrantTransaction, withOAuthGrantLock } from './oauth-grant-transaction.server'

const passwordResetContext = new AsyncLocalStorage<{ url?: string }>()

export async function hasPasswordCredential(db: Db, userId: string) {
  const [credential] = await db.select({ id: account.id }).from(account).where(and(
    eq(account.userId, userId), eq(account.providerId, 'credential'), isNotNull(account.password),
  )).limit(1)
  return Boolean(credential)
}

export async function listInstanceAccounts(
  { db, authz }: { db: Db; authz: AuthzService },
  actor: ActorContext,
) {
  await authz.requirePlatformAdmin(actor)
  return db.select({
    id: user.id, name: user.name, email: user.email, role: user.role, createdAt: user.createdAt,
  }).from(user).orderBy(user.name, user.id)
}

export async function issuePasswordResetLink(
  { db, auth, authz }: { db: Db; auth: Auth; authz: AuthzService },
  actor: ActorContext,
  userId: string,
) {
  await authz.requirePlatformAdmin(actor)
  const [target] = await db.select({ email: user.email }).from(user).where(eq(user.id, userId))
  if (!target) throw new NotFoundError()
  const link: { url?: string } = {}
  await passwordResetContext.run(link, () =>
    auth.api.requestPasswordReset({ body: { email: target.email, redirectTo: '/reset-password' } }),
  )
  if (!link.url) throw new NotFoundError()
  return link.url
}

function isOAuthOperator(user?: Record<string, unknown>) {
  if (!user) return false
  const banned = user.banned === true && (!(user.banExpires instanceof Date) || user.banExpires > new Date())
  return !banned && typeof user.role === 'string' && user.role.split(',').includes('admin')
}

function serializeOAuthGrantEndpoint<Endpoint extends (...args: never[]) => unknown>(db: Db, endpoint: Endpoint): Endpoint {
  return new Proxy(endpoint, {
    async apply(target, thisArg, args) {
      const result = await withOAuthGrantLock(db, async () => {
        try {
          return { value: await Reflect.apply(target, thisArg, args) }
        } catch (error) {
          // Replay rejection can also revoke previously issued tokens. Keep those writes when returning the OAuth error.
          if (isAPIError(error)) return { error }
          throw error
        }
      })
      if ('error' in result) throw result.error
      return result.value
    },
  })
}

export function createAuth(db: Db, env: Pick<ServerEnv, 'BETTER_AUTH_URL' | 'BETTER_AUTH_SECRET'>) {
  const resource = env.BETTER_AUTH_URL
  const authDb = useOAuthGrantTransaction(db)
  const oauthOptions = {
    loginPage: '/login',
    consentPage: '/oauth/consent',
    // ChatGPT connects with OpenID Connect by default and reads the signed-in account from UserInfo.
    scopes: [...scopeSchema.options, ...ACCOUNT_SCOPES],
    resources: [resource, `${resource}/api/v1`, `${resource}/mcp`],
    grantTypes: ['authorization_code', 'refresh_token'],
    disableJwtPlugin: true,
    clientRegistrationRequirePKCE: true,
    allowDynamicClientRegistration: true,
    allowUnauthenticatedClientRegistration: true,
    clientRegistrationDefaultApplicationType: 'infer',
    clientRegistrationAllowedResources: [`${resource}/mcp`],
    rateLimit: { register: { window: 60, max: 10 } },
    clientPrivileges: ({ user }) => isOAuthOperator(user),
    resourcePrivileges: ({ user }) => isOAuthOperator(user),
    async customTokenResponseFields({ grantType, user, verificationValue }) {
      if (grantType === 'authorization_code' && user && verificationValue) {
        const clientId = verificationValue.query.client_id
        const [client] = typeof clientId === 'string'
          ? await authDb.select({ skipConsent: oauthClient.skipConsent }).from(oauthClient).where(eq(oauthClient.clientId, clientId))
          : []
        if (!client?.skipConsent) {
          const reference = verificationValue.referenceId === undefined
            ? isNull(oauthConsent.referenceId) : eq(oauthConsent.referenceId, verificationValue.referenceId)
          const [grant] = typeof clientId === 'string' ? await authDb.select({
            scopes: oauthConsent.scopes, resources: oauthConsent.resources,
          }).from(oauthConsent).where(and(eq(oauthConsent.clientId, clientId), eq(oauthConsent.userId, user.id), reference)) : []
          const scopes = verificationValue.query.scope?.split(' ') ?? []
          const resources = verificationValue.resource ?? verificationValue.query.resource ?? []
          if (!grant || !scopes.every((scope) => grant.scopes.includes(scope)) ||
              ![resources].flat().every((resource) => grant.resources?.includes(resource))) {
            throw new APIError('BAD_REQUEST', { error: 'invalid_grant', error_description: 'OAuth consent is no longer active' })
          }
        }
      }
      return {}
    },
  } satisfies OAuthOptions<readonly string[]>

  const organizationPlugin = organization()
  const adminPlugin = admin()
  const oauthProviderPlugin = oauthProvider(oauthOptions)
  const oauthEndpoints = oauthProviderPlugin.endpoints
  const oauthPlugin = {
    ...oauthProviderPlugin,
    endpoints: {
      ...oauthEndpoints,
      oauth2Authorize: serializeOAuthGrantEndpoint(db, oauthEndpoints.oauth2Authorize),
      oauth2Consent: serializeOAuthGrantEndpoint(db, oauthEndpoints.oauth2Consent),
      oauth2Continue: serializeOAuthGrantEndpoint(db, oauthEndpoints.oauth2Continue),
      oauth2Token: serializeOAuthGrantEndpoint(db, oauthEndpoints.oauth2Token),
    },
  }
  // Organization commands enter through the core service and its transaction locks.
  const organizationWritePaths = Object.values(organizationPlugin.endpoints)
    .filter((endpoint) => endpoint.options.method !== 'GET')
    .map((endpoint) => endpoint.path)
    .filter((path): path is Exclude<typeof path, undefined> => path !== undefined)
  // The admin plugin supplies the user fields and session checks for bootstrap.
  const adminPaths = Object.values(adminPlugin.endpoints).map((endpoint) => endpoint.path)

  return betterAuth({
    appName: 'Open Agent Inbox',
    baseURL: resource,
    basePath: '/api/auth',
    secret: env.BETTER_AUTH_SECRET,
    advanced: { ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] } },
    logger: {
      level: 'warn',
      log(level, message, ...args) {
        const error = args[0]
        if (message === 'Failed to validate API key:' && isAPIError(error) && error.statusCode < 500) return
        const log = level === 'error' ? console.error : console.warn
        log(JSON.stringify({ event: 'better_auth', level }))
      },
    },
    database: drizzleAdapter(authDb, { provider: 'pg', schema, transaction: true }),
    rateLimit: { storage: 'database' },
    disabledPaths: [...organizationWritePaths, ...adminPaths, oauthPlugin.endpoints.deleteOAuthConsent.path, '/request-password-reset'],
    databaseHooks: {
      user: {
        create: {
          async before(_user, context) {
            if (context?.path === adminPlugin.endpoints.createUser.path) return { data: { emailVerified: true } }
          },
        },
      },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path === oauthEndpoints.registerOAuthClient.path) {
          // MCP clients that omit the method are public PKCE clients; RFC 7591 would otherwise make them confidential.
          ctx.body ??= {}
          ctx.body.token_endpoint_auth_method ??= 'none'
          if (!['none', 'client_secret_post', 'client_secret_basic'].includes(ctx.body.token_endpoint_auth_method)) {
            throw new APIError('BAD_REQUEST', { error: 'invalid_client_metadata' })
          }
          // Native registration also permits private schemes and IPv6 loopback.
          for (const redirects of [ctx.body.redirect_uris, ctx.body.post_logout_redirect_uris]) {
            if (Array.isArray(redirects) && redirects.some((uri) =>
              typeof uri !== 'string' || !/^(?:https:\/\/|http:\/\/(?:localhost|127\.0\.0\.1)(?=[:/?#]|$))/i.test(uri))) {
              throw new APIError('BAD_REQUEST', { error: 'invalid_redirect_uri' })
            }
          }
          // Default only DCR clients to MCP. Global defaults also affect operator-created clients.
          ctx.body.resources ??= [`${resource}/mcp`]
          return
        }
        if (ctx.path !== '/sign-up/email') return
        const [setting] = await db.select({ value: platformSettings.value }).from(platformSettings)
          .where(eq(platformSettings.key, allowSignUpKey))
        if (setting?.value !== true) throw new APIError('FORBIDDEN', { message: 'Sign up is disabled' })
      }),
    },
    emailAndPassword: {
      enabled: true,
      ...PASSWORD_LIMITS,
      disableSignUp: false,
      resetPasswordTokenExpiresIn: 3600,
      async sendResetPassword({ url }) {
        const capture = passwordResetContext.getStore()
        if (capture) capture.url = url
      },
    },
    user: {
      additionalFields: {
        locale: { type: 'string', required: false, input: false },
        theme: { type: 'string', required: false, input: false },
        timezone: { type: 'string', required: false, input: false },
      },
    },
    plugins: [
      organizationPlugin,
      adminPlugin,
      apiKey({
        configId: API_KEY_CONFIG_ID,
        references: 'organization',
        defaultPrefix: API_KEY_PREFIX,
        enableMetadata: true,
        enableSessionForAPIKeys: false,
        disableKeyHashing: false,
        rateLimit: { timeWindow: 60_000, maxRequests: 120 },
      }),
      oauthPlugin,
      {
        id: 'openagentinbox-token-verification',
        endpoints: {
          verifyOpenAgentAccessToken: createAuthEndpoint.serverOnly(
            { method: 'POST', body: z.object({ token: z.string().min(1) }) },
            async (ctx) => {
              try {
                const payload = await getOAuthProviderApi(ctx, oauthPlugin.options)
                  .requireActiveAccessToken(ctx.body.token)
                let audience = (Array.isArray(payload.aud) ? payload.aud : [payload.aud]).filter((claim): claim is string => typeof claim === 'string')
                // RFC 8707 lets the server pick a default when the client sends no `resource`, which some MCP clients omit.
                // Such a token is bound to the resources the client registered for, never to every resource.
                if (audience.length === 0 && typeof payload.client_id === 'string') {
                  const linked = await authDb.select({ identifier: oauthClientResource.resourceId }).from(oauthClientResource)
                    .where(eq(oauthClientResource.clientId, payload.client_id))
                  audience = linked.map((row) => row.identifier).filter((claim) => oauthOptions.resources.includes(claim))
                  if (audience.length > 0) payload.aud = audience.length === 1 ? audience[0] : audience
                }
                if (!audience.some((claim) => claim !== undefined && oauthOptions.resources.includes(claim)) ||
                    payload.cnf || !payload.sub) return null
                return payload
              } catch (error) {
                if (isAPIError(error) && ['BAD_REQUEST', 'UNAUTHORIZED', 'FORBIDDEN'].includes(String(error.status))) {
                  return null
                }
                throw error
              }
            },
          ),
        },
      },
      lastLoginMethod({ storeInDatabase: false }),
      i18n({
        translations: { en: {}, 'zh-CN': {}, 'zh-TW': {}, ja: {}, es: {} },
        defaultLocale: 'en',
        detection: ['session', 'cookie', 'header'],
        localeCookie: LOCALE_COOKIE_NAME,
      }),
      twoFactor({ issuer: 'Open Agent Inbox' }),
      passkey({ rpID: new URL(resource).hostname, rpName: 'Open Agent Inbox', origin: resource }),
    ],
  })
}

export type Auth = ReturnType<typeof createAuth>
