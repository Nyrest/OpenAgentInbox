import { createHash } from 'node:crypto'
import { apiKey } from '@better-auth/api-key'
import { i18n } from '@better-auth/i18n'
import { getOAuthProviderApi, oauthProvider, type OAuthOptions } from '@better-auth/oauth-provider'
import { passkey } from '@better-auth/passkey'
import type { SystemMail } from '@openagentinbox/core'
import { oauthClient, oauthConsent, schema, type Db } from '@openagentinbox/db'
import { LOCALE_COOKIE_NAME } from '@openagentinbox/i18n'
import { API_KEY_PREFIX, scopeSchema } from '@openagentinbox/shared'
import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { APIError, createAuthEndpoint, isAPIError } from 'better-auth/api'
import { admin, lastLoginMethod, organization, twoFactor } from 'better-auth/plugins'
import { and, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { API_KEY_CONFIG_ID, CLIENT_IP_HEADER } from './auth-constants'
import { useOAuthGrantTransaction, withOAuthGrantLock } from './oauth-grant-transaction.server'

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

export function createAuth(db: Db, env = process.env, sendMail?: (mail: SystemMail) => Promise<unknown>) {
  if (!env.BETTER_AUTH_SECRET || Buffer.byteLength(env.BETTER_AUTH_SECRET) < 32) {
    throw new Error('BETTER_AUTH_SECRET must contain at least 32 bytes')
  }
  const baseURL = new URL(env.BETTER_AUTH_URL || 'http://localhost:3000')
  if (!['http:', 'https:'].includes(baseURL.protocol) || baseURL.username || baseURL.password ||
      baseURL.pathname !== '/' || baseURL.search || baseURL.hash) {
    throw new Error('BETTER_AUTH_URL must be an HTTP(S) origin')
  }
  const resource = baseURL.origin
  const authDb = useOAuthGrantTransaction(db)
  const oauthOptions = {
    loginPage: '/login',
    consentPage: '/oauth/consent',
    scopes: [...scopeSchema.options, 'offline_access'],
    resources: [resource, `${resource}/api/v1`, `${resource}/mcp`],
    grantTypes: ['authorization_code', 'refresh_token'],
    disableJwtPlugin: true,
    clientRegistrationRequirePKCE: true,
    allowDynamicClientRegistration: false,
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
    baseURL: baseURL.origin,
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
    disabledPaths: [...organizationWritePaths, ...adminPaths, oauthPlugin.endpoints.deleteOAuthConsent.path],
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 12,
      disableSignUp: env.AUTH_ALLOW_SIGNUP !== 'true',
      sendResetPassword: sendMail && (async ({ user, url, token }) => {
        await sendMail({
          to: user.email, subject: 'Reset your password', text: url,
          idempotencyKey: 'password-reset:' + createHash('sha256').update(token).digest('hex'),
        })
      }),
    },
    emailVerification: sendMail ? {
      async sendVerificationEmail({ user, url, token }) {
        await sendMail({
          to: user.email, subject: 'Verify your email address', text: url,
          idempotencyKey: 'email-verification:' + createHash('sha256').update(token).digest('hex'),
        })
      },
    } : undefined,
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
                const audience = Array.isArray(payload.aud) ? payload.aud : [payload.aud]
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
      passkey({ rpID: baseURL.hostname, rpName: 'Open Agent Inbox', origin: baseURL.origin }),
    ],
  })
}

export type Auth = ReturnType<typeof createAuth>
