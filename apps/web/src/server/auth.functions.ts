import { userPreferencesUpdateSchema } from '@openagentinbox/core'
import { localeCookie, resolveLocale } from '@openagentinbox/i18n'
import { themeSchema, type Theme } from '@openagentinbox/shared'
import { createServerFn } from '@tanstack/react-start'
import { getRequest, setResponseHeader } from '@tanstack/react-start/server'
import { isAPIError } from 'better-auth/api'
import { z } from 'zod'
import { createOrganizationApiKeySchema, issueOrganizationApiKey } from '../lib/api-keys.server'
import { hasPasswordCredential, issuePasswordResetLink, listInstanceAccounts } from '../lib/auth'
import { PASSWORD_LIMITS } from '../lib/auth-constants'
import { getWebRuntime } from '../lib/runtime.server'
import { requireWebSession } from './session.server'

const THEME_COOKIE_NAME = 'oai_theme'
const ACCENT_COOKIE_NAME = 'oai_accent'
const REMOTE_IMAGES_COOKIE_NAME = 'oai_remote_images'
const VALID_ACCENTS = new Set(['indigo', 'blue', 'violet', 'emerald', 'rose', 'amber'] as const)
type ShellAccent = 'indigo' | 'blue' | 'violet' | 'emerald' | 'rose' | 'amber'

function readThemeCookie(cookieHeader: string | null): Theme | undefined {
  if (!cookieHeader) return undefined
  for (const item of cookieHeader.split(';')) {
    const [name, value] = item.trim().split('=', 2)
    if (name === THEME_COOKIE_NAME) return themeSchema.safeParse(value).data
  }
  return undefined
}

function readAccentCookie(cookieHeader: string | null): ShellAccent | undefined {
  if (!cookieHeader) return undefined
  for (const item of cookieHeader.split(';')) {
    const [name, value] = item.trim().split('=', 2)
    if (name === ACCENT_COOKIE_NAME && value && VALID_ACCENTS.has(value as ShellAccent)) {
      return value as ShellAccent
    }
  }
  return undefined
}

export function readRemoteImagesCookie(cookieHeader: string | null, userId?: string): boolean {
  if (!userId || !cookieHeader) return false
  const expected = `${REMOTE_IMAGES_COOKIE_NAME}=${encodeURIComponent(userId)}`
  return cookieHeader.split(';').some(item => item.trim() === expected)
}

function themeCookie(theme: Theme, secure: boolean): string {
  return `${THEME_COOKIE_NAME}=${theme}; Path=/; Max-Age=31536000; SameSite=Lax${secure ? '; Secure' : ''}`
}

export const getAuthCapabilities = createServerFn().handler(async () => {
  const { config } = await getWebRuntime()
  const { allowSignUp } = await config.getSystemSettings()
  return { allowSignUp }
})

export const listInstanceUsers = createServerFn().handler(async () => {
  const services = await requireWebSession()
  return listInstanceAccounts(services, services.actor)
})

export const getAccountSecurity = createServerFn().handler(async () => {
  const { auth, request, db, actor } = await requireWebSession()
  const [passkeys, hasPassword] = await Promise.all([
    auth.api.listPasskeys({ headers: request.headers }),
    actor.userId ? hasPasswordCredential(db, actor.userId) : false,
  ])
  return { hasPassword, passkeys: passkeys.map(({ id, name, createdAt }) => ({ id, name, createdAt })) }
})

export const createPasswordResetLink = createServerFn({ method: 'POST' })
  .validator(z.strictObject({ userId: z.string().min(1).max(128) }))
  .handler(async ({ data }) => {
    const services = await requireWebSession()
    return issuePasswordResetLink(services, services.actor, data.userId)
  })

export const redeemPasswordResetLink = createServerFn({ method: 'POST' })
  .validator(z.strictObject({ token: z.string().min(1).max(128), newPassword: z.string().min(PASSWORD_LIMITS.minPasswordLength).max(PASSWORD_LIMITS.maxPasswordLength) }))
  .handler(async ({ data }) => {
    setResponseHeader('Cache-Control', 'private, no-store')
    const { auth } = await getWebRuntime()
    try {
      await auth.api.resetPassword({ body: data })
      return true
    } catch (error) {
      if (isAPIError(error) && (error.body?.code === 'INVALID_TOKEN' || error.body?.code === 'USER_NOT_FOUND')) return false
      throw error
    }
  })

export const getCurrentSession = createServerFn().handler(async () => {
  setResponseHeader('Cache-Control', 'private, no-store')
  const { auth } = await getWebRuntime()
  const result = await auth.api.getSession({
    headers: getRequest().headers,
    query: { disableCookieCache: true },
  })
  if (!result || result.user.banned) return null
  const { id, name, email, image, locale, theme, timezone, role, twoFactorEnabled } = result.user
  return {
    user: {
      id,
      name,
      email,
      image,
      locale,
      theme,
      timezone,
      role: typeof role === 'string' ? role : null,
      twoFactorEnabled: Boolean(twoFactorEnabled),
    },
    expiresAt: result.session.expiresAt,
  }
})

export const getSessionSnapshot = createServerFn().handler(async () => {
  const headers = getRequest().headers
  const session = await getCurrentSession()
  const cookieHeader = headers.get('cookie')
  return {
    session,
    organizationId: /(?:^|;\s*)oai_org_id=([a-zA-Z0-9_-]+)/.exec(cookieHeader ?? '')?.[1] ?? null,
    preferences: {
      locale: resolveLocale({
        profileLocale: session?.user.locale,
        cookieHeader: cookieHeader ?? undefined,
        acceptLanguage: headers.get('accept-language') ?? undefined,
      }),
      theme: themeSchema.safeParse(session?.user.theme).data ?? readThemeCookie(cookieHeader) ?? 'system',
      accent: readAccentCookie(cookieHeader) ?? 'indigo',
      userId: session?.user.id,
      loadRemoteImages: readRemoteImagesCookie(cookieHeader, session?.user.id),
      timezone: session?.user.timezone ?? null,
    },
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
    const secure = String(auth.options.baseURL).startsWith('https:')
    const cookies: string[] = []
    if (data.locale !== undefined) {
      cookies.push(localeCookie(updated.locale, { secure }))
    }
    if (data.theme !== undefined) {
      cookies.push(themeCookie(updated.theme, secure))
    }
    if (cookies.length === 1) {
      setResponseHeader('Set-Cookie', cookies[0]!)
    } else if (cookies.length > 1) {
      setResponseHeader('Set-Cookie', cookies)
    }
    return updated
  })

export const createOrganizationApiKey = createServerFn({ method: 'POST' })
  .validator(createOrganizationApiKeySchema)
  .handler(async ({ data }) => {
    const { actor, db, auth, authz } = await requireWebSession()
    return issueOrganizationApiKey({ db, auth, authz }, actor, data)
  })
