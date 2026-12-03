import type { AuthVerifier } from '@openagentinbox/core'
import { scopeSchema } from '@openagentinbox/shared'
import { z } from 'zod'
import type { Auth } from './auth'
import { API_KEY_CONFIG_ID, API_KEY_PERMISSIONS_NAMESPACE } from './auth-constants'

const inboxRestriction = z.object({ inboxIds: z.array(z.string().min(1)).optional() })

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
      if (!result.valid || !result.key || result.key.configId !== API_KEY_CONFIG_ID) return null

      const metadata = inboxRestriction.safeParse(result.key.metadata ?? {})
      const scopes = scopeSchema.array().safeParse(
        result.key.permissions?.[API_KEY_PERMISSIONS_NAMESPACE] ?? [],
      )
      if (!metadata.success || !scopes.success) return null
      return {
        organizationId: result.key.referenceId,
        scopes: scopes.data,
        inboxIds: metadata.data.inboxIds,
        credentialId: result.key.id,
      }
    },
    async verifyOAuthToken(token) {
      const payload = await auth.api.verifyOpenAgentAccessToken({ body: { token } })
      if (!payload?.sub) return null
      const scopes = typeof payload.scope === 'string' ? payload.scope.split(' ') : []
      return {
        userId: payload.sub,
        scopes: scopes.flatMap((scope) => {
          const result = scopeSchema.safeParse(scope)
          return result.success ? [result.data] : []
        }),
        credentialId: payload.jti,
      }
    },
  }
}
