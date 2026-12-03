import { localeCookie, type Locale } from '@openagentinbox/i18n'
import type { Theme } from '@openagentinbox/shared'
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { updateUserPreferences } from '../server/auth.functions'

type PreferencesContextValue = {
  locale: Locale
  theme: Theme
  timezone: string
  setLocale: (next: Locale, persistToProfile?: boolean) => void
  setTheme: (next: Theme, persistToProfile?: boolean) => void
  setTimezone: (next: string, persistToProfile?: boolean) => void
}

const PreferencesContext = createContext<PreferencesContextValue | null>(null)

function writeClientCookie(name: string, value: string) {
  if (typeof document === 'undefined') return
  const secure = typeof window !== 'undefined' && window.location.protocol === 'https:' ? '; Secure' : ''
  document.cookie = `${name}=${value}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`
}

export function PreferencesProvider({
  initialLocale,
  initialTheme,
  initialTimezone,
  children,
}: {
  initialLocale: Locale
  initialTheme: Theme
  initialTimezone: string
  children: ReactNode
}) {
  const { i18n } = useTranslation()
  const [locale, setLocaleState] = useState<Locale>(initialLocale)
  const [theme, setThemeState] = useState<Theme>(initialTheme)
  const [timezone, setTimezoneState] = useState<string>(initialTimezone)

  useEffect(() => {
    document.documentElement.lang = locale
  }, [locale])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    const isDark =
      theme === 'dark' || (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches)
    document.documentElement.classList.toggle('dark', isDark)
  }, [theme])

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
        void updateUserPreferences({ data: { locale: next } }).catch(() => {
          // Guest sessions keep the selected locale in the cookie without blocking the UI.
        })
      }
    },
    [i18n],
  )

  const setTheme = useCallback((next: Theme, persistToProfile = true) => {
    setThemeState(next)
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.theme = next
      const isDark =
        next === 'dark' || (next === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches)
      document.documentElement.classList.toggle('dark', isDark)
      writeClientCookie('oai_theme', next)
    }
    if (persistToProfile) {
      void updateUserPreferences({ data: { theme: next } }).catch(() => {
        // Guest sessions keep the selected theme in the cookie without blocking the UI.
      })
    }
  }, [])

  const setTimezone = useCallback((next: string, persistToProfile = true) => {
    setTimezoneState(next)
    if (persistToProfile) {
      void updateUserPreferences({ data: { timezone: next } }).catch(() => {})
    }
  }, [])

  const value = useMemo(
    () => ({ locale, theme, timezone, setLocale, setTheme, setTimezone }),
    [locale, theme, timezone, setLocale, setTheme, setTimezone],
  )

  return <PreferencesContext.Provider value={value}>{children}</PreferencesContext.Provider>
}

export function usePreferences(): PreferencesContextValue {
  const ctx = useContext(PreferencesContext)
  if (!ctx) throw new Error('usePreferences must be used within PreferencesProvider')
  return ctx
}
