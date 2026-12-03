import { userPreferencesUpdateSchema } from '@openagentinbox/core'
import { localeCookie, resolveLocale } from '@openagentinbox/i18n'
import { themeSchema } from '@openagentinbox/shared'
import { createServerFn } from '@tanstack/react-start'
import { getRequest, setResponseHeader } from '@tanstack/react-start/server'
import { createOrganizationApiKeySchema, issueOrganizationApiKey } from '../lib/api-keys.server'
import { getWebRuntime } from '../lib/runtime.server'
import { requireWebSession } from './session.server'

export const getCurrentSession = createServerFn().handler(async () => {
  setResponseHeader('Cache-Control', 'private, no-store')
  const { auth } = await getWebRuntime()
  const result = await auth.api.getSession({
    headers: getRequest().headers,
    query: { disableCookieCache: true },
  })
  if (!result || result.user.banned) return null
  const { id, name, email, image, locale, theme, timezone } = result.user
  return { user: { id, name, email, image, locale, theme, timezone }, expiresAt: result.session.expiresAt }
})

export const getShellPreferences = createServerFn().handler(async () => {
  const headers = getRequest().headers
  const session = await getCurrentSession()
  return {
    locale: resolveLocale({
      profileLocale: session?.user.locale,
      cookieHeader: headers.get('cookie') ?? undefined,
      acceptLanguage: headers.get('accept-language') ?? undefined,
    }),
    theme: themeSchema.safeParse(session?.user.theme).data ?? 'system',
  }
})

export const getCurrentOrganizations = createServerFn().handler(async () => {
  const { actor, organizations } = await requireWebSession()
  return organizations.list(actor)
})

export const getUserPreferences = createServerFn().handler(async () => {
  const { actor, preferences } = await requireWebSession()
  return preferences.get(actor)
})

export const updateUserPreferences = createServerFn({ method: 'POST' })
  .validator(userPreferencesUpdateSchema)
  .handler(async ({ data }) => {
    const { actor, preferences, auth } = await requireWebSession()
    const updated = await preferences.update(actor, data)
    if (data.locale !== undefined) {
      setResponseHeader('Set-Cookie', localeCookie(updated.locale, {
        secure: String(auth.options.baseURL).startsWith('https:'),
      }))
    }
    return updated
  })

export const createOrganizationApiKey = createServerFn({ method: 'POST' })
  .validator(createOrganizationApiKeySchema)
  .handler(async ({ data }) => {
    const { actor, db, auth, authz } = await requireWebSession()
    return issueOrganizationApiKey({ db, auth, authz }, actor, data)
  })
