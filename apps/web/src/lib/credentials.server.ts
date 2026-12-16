import type { AuthVerifier } from '@openagentinbox/core'
import { apiKeyRestrictionsSchema, RateLimitedError, scopeSchema } from '@openagentinbox/shared'
import { z } from 'zod'
import type { Auth } from './auth'
import { API_KEY_CONFIG_ID, API_KEY_PERMISSIONS_NAMESPACE } from './auth-constants'

const limitDetails = z.object({ details: z.object({ tryAgainIn: z.number().nonnegative() }) })

export function createCredentialVerifier(auth: Auth): AuthVerifier {
  return {
    async verifySession(headers) {
      const session = await auth.api.getSession({ headers, query: { disableCookieCache: true } })
      return session && !session.user.banned
        ? { userId: session.user.id, credentialId: session.session.id }
        : null
    },
    async verifyApiKey(key) {
      const result = await auth.api.verifyApiKey({ body: { key, configId: API_KEY_CONFIG_ID } })
      if (result.error?.code === 'RATE_LIMITED') {
        const limit = limitDetails.safeParse(result.error)
        throw new RateLimitedError(limit.success ? Math.max(1, Math.ceil(limit.data.details.tryAgainIn / 1000)) : 60)
      }
      if (!result.valid || !result.key || result.key.configId !== API_KEY_CONFIG_ID) return null

      const metadata = apiKeyRestrictionsSchema.safeParse(result.key.metadata ?? {})
      const scopes = scopeSchema.array().safeParse(
        result.key.permissions?.[API_KEY_PERMISSIONS_NAMESPACE] ?? [],
      )
      if (!metadata.success || !scopes.success) return null
      return {
        organizationId: result.key.referenceId,
        scopes: scopes.data,
        domainIds: metadata.data.domainIds ?? undefined,
        inboxIds: metadata.data.inboxIds,
        credentialId: result.key.id,
      }
    },
    async verifyOAuthToken(token) {
      const payload = await auth.api.verifyOpenAgentAccessToken({ body: { token } })
      if (!payload?.sub) return null
      const scopes = typeof payload.scope === 'string' ? payload.scope.split(' ') : []
      const audiences = Array.isArray(payload.aud) ? payload.aud : typeof payload.aud === 'string' ? [payload.aud] : []
      return {
        userId: payload.sub,
        audiences,
        scopes: scopes.flatMap((scope) => {
          const result = scopeSchema.safeParse(scope)
          return result.success ? [result.data] : []
        }),
        credentialId: payload.jti,
      }
    },
  }
}
