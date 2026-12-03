import { apiKey } from '@better-auth/api-key'
import { i18n } from '@better-auth/i18n'
import { getOAuthProviderApi, oauthProvider, type OAuthOptions } from '@better-auth/oauth-provider'
import { passkey } from '@better-auth/passkey'
import { schema, type Db } from '@openagentinbox/db'
import { LOCALE_COOKIE_NAME } from '@openagentinbox/i18n'
import { API_KEY_PREFIX, scopeSchema } from '@openagentinbox/shared'
import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { createAuthEndpoint, isAPIError } from 'better-auth/api'
import { admin, lastLoginMethod, organization, twoFactor } from 'better-auth/plugins'
import { z } from 'zod'
import { API_KEY_CONFIG_ID, CLIENT_IP_HEADER } from './auth-constants'

function isOAuthOperator(user?: Record<string, unknown>) {
  if (!user) return false
  const banned = user.banned === true && (!(user.banExpires instanceof Date) || user.banExpires > new Date())
  return !banned && typeof user.role === 'string' && user.role.split(',').includes('admin')
}

export function createAuth(db: Db, env = process.env) {
  if (!env.BETTER_AUTH_SECRET || Buffer.byteLength(env.BETTER_AUTH_SECRET) < 32) {
    throw new Error('BETTER_AUTH_SECRET must contain at least 32 bytes')
  }
  const baseURL = new URL(env.BETTER_AUTH_URL || 'http://localhost:3000')
  if (!['http:', 'https:'].includes(baseURL.protocol) || baseURL.username || baseURL.password ||
      baseURL.pathname !== '/' || baseURL.search || baseURL.hash) {
    throw new Error('BETTER_AUTH_URL must be an HTTP(S) origin')
  }
  const resource = baseURL.origin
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
  } satisfies OAuthOptions<readonly string[]>

  const organizationPlugin = organization()
  const adminPlugin = admin()
  const oauthPlugin = oauthProvider(oauthOptions)
  // Organization commands enter through the core service and its transaction locks.
  const organizationWritePaths = Object.values(organizationPlugin.endpoints)
    .filter((endpoint) => endpoint.options.method !== 'GET')
    .map((endpoint) => endpoint.path)
    .filter((path): path is Exclude<typeof path, undefined> => path !== undefined)
  // The admin plugin supplies the user fields and session checks for bootstrap.
  const adminPaths = Object.values(adminPlugin.endpoints).map((endpoint) => endpoint.path)

  return betterAuth({
    appName: 'OpenAgentInbox',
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
    database: drizzleAdapter(db, { provider: 'pg', schema, transaction: true }),
    disabledPaths: [...organizationWritePaths, ...adminPaths],
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 12,
      disableSignUp: env.AUTH_ALLOW_SIGNUP !== 'true',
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
      ...(env.AUTH_ENABLE_TWO_FACTOR === 'true' ? [twoFactor()] : []),
      ...(env.AUTH_ENABLE_PASSKEY === 'true'
        ? [passkey({ rpID: baseURL.hostname, rpName: 'OpenAgentInbox', origin: baseURL.origin })]
        : []),
    ],
  })
}

export type Auth = ReturnType<typeof createAuth>
