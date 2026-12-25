import { localeCookie, type Locale } from '@openagentinbox/i18n'
import type { Theme } from '@openagentinbox/shared'
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { updateUserPreferences } from '../server/auth.functions'

export const ACCENT_PRESETS = ['indigo', 'blue', 'violet', 'emerald', 'rose', 'amber'] as const
export type AccentColor = (typeof ACCENT_PRESETS)[number]

export function isAccentColor(value: string | undefined): value is AccentColor {
  return Boolean(value && (ACCENT_PRESETS as readonly string[]).includes(value))
}

type PreferencesContextValue = {
  locale: Locale
  theme: Theme
  accent: AccentColor
  timezone: string
  loadRemoteImages: boolean
  setLocale: (next: Locale, persistToProfile?: boolean) => void
  setTheme: (next: Theme, persistToProfile?: boolean) => void
  setAccent: (next: AccentColor) => void
  setTimezone: (next: string, persistToProfile?: boolean) => void
  setLoadRemoteImages: (next: boolean) => void
}

const PreferencesContext = createContext<PreferencesContextValue | null>(null)

function writeClientCookie(name: string, value: string) {
  if (typeof document === 'undefined') return
  const secure = typeof window !== 'undefined' && window.location.protocol === 'https:' ? '; Secure' : ''
  document.cookie = `${name}=${value}; Path=/; Max-Age=${value ? 31536000 : 0}; SameSite=Lax${secure}`
}

type TimezoneChoice = { userId?: string; timezone: string }

export function effectiveTimezone(
  userId: string | undefined, profile: string | null, browser: string, choice: TimezoneChoice | null,
) {
  if (!userId) return browser
  return choice?.userId === userId ? choice.timezone : profile ?? browser
}

export function PreferencesProvider({
  userId,
  initialLocale,
  initialTheme,
  initialAccent = 'indigo',
  initialTimezone,
  initialLoadRemoteImages = false,
  children,
}: {
  userId?: string
  initialLocale: Locale
  initialTheme: Theme
  initialAccent?: AccentColor
  initialTimezone: string | null
  initialLoadRemoteImages?: boolean
  children: ReactNode
}) {
  const { i18n } = useTranslation()
  const [locale, setLocaleState] = useState<Locale>(initialLocale)
  const [theme, setThemeState] = useState<Theme>(initialTheme)
  const [accent, setAccentState] = useState<AccentColor>(initialAccent)
  const [browserTimezone, setBrowserTimezone] = useState('UTC')
  const [choice, setChoice] = useState<TimezoneChoice | null>(null)
  if (choice && choice.userId !== userId) setChoice(null)
  const timezone = effectiveTimezone(userId, initialTimezone, browserTimezone, choice)
  const [remote, setRemote] = useState({ userId, enabled: initialLoadRemoteImages })
  // Reset before rendering children so a new account never fetches images with the old consent.
  if (remote.userId !== userId) setRemote({ userId, enabled: initialLoadRemoteImages })
  const loadRemoteImages = Boolean(userId && remote.userId === userId && remote.enabled)

  useEffect(() => {
    setBrowserTimezone(Intl.DateTimeFormat().resolvedOptions().timeZone)
  }, [])

  useEffect(() => {
    document.documentElement.lang = locale
  }, [locale])

  useEffect(() => {
    const root = document.documentElement
    root.dataset.theme = theme
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const syncAppearance = () => root.classList.toggle('dark', theme === 'dark' || (theme === 'system' && media.matches))
    syncAppearance()
    if (theme !== 'system') return
    media.addEventListener('change', syncAppearance)
    return () => media.removeEventListener('change', syncAppearance)
  }, [theme])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const savedAccent = window.localStorage.getItem('oai_accent') ?? undefined
    if (isAccentColor(savedAccent) && savedAccent !== accent && initialAccent === 'indigo') {
      setAccentState(savedAccent)
    }
    window.localStorage.removeItem('oai_remote_images')
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    document.documentElement.dataset.accent = accent
  }, [accent])

  const setLocale = useCallback(
    (next: Locale, persistToProfile = true) => {
      setLocaleState(next)
      void i18n.changeLanguage(next)
      if (typeof document !== 'undefined') {
        document.documentElement.lang = next
        document.cookie = localeCookie(next, {
          secure: typeof window !== 'undefined' && window.location.protocol === 'https:',
        })
      }
      if (persistToProfile) {
        void updateUserPreferences({ data: { locale: next } }).catch(() => {})
      }
    },
    [i18n],
  )

  const setTheme = useCallback((next: Theme, persistToProfile = true) => {
    setThemeState(next)
    if (typeof document !== 'undefined') {
      writeClientCookie('oai_theme', next)
    }
    if (persistToProfile) {
      void updateUserPreferences({ data: { theme: next } }).catch(() => {})
    }
  }, [])

  const setAccent = useCallback((next: AccentColor) => {
    setAccentState(next)
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.accent = next
      writeClientCookie('oai_accent', next)
    }
    if (typeof window !== 'undefined') {
      window.localStorage.setItem('oai_accent', next)
    }
  }, [])

  const setTimezone = useCallback((next: string, persistToProfile = true) => {
    setChoice({ userId, timezone: next })
    if (persistToProfile) {
      void updateUserPreferences({ data: { timezone: next } }).catch(() => {})
    }
  }, [userId])

  const setLoadRemoteImages = useCallback((next: boolean) => {
    if (!userId) return
    setRemote({ userId, enabled: next })
    writeClientCookie('oai_remote_images', next ? encodeURIComponent(userId) : '')
  }, [userId])

  const value = useMemo(
    () => ({
      locale,
      theme,
      accent,
      timezone,
      loadRemoteImages,
      setLocale,
      setTheme,
      setAccent,
      setTimezone,
      setLoadRemoteImages,
    }),
    [locale, theme, accent, timezone, loadRemoteImages, setLocale, setTheme, setAccent, setTimezone, setLoadRemoteImages],
  )

  return <PreferencesContext.Provider value={value}>{children}</PreferencesContext.Provider>
}

export function usePreferences(): PreferencesContextValue {
  const ctx = useContext(PreferencesContext)
  if (!ctx) throw new Error('usePreferences must be used within PreferencesProvider')
  return ctx
}
