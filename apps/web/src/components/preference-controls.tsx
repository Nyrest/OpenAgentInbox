import { SUPPORTED_LOCALES, type Locale } from '@openagentinbox/i18n'
import type { Theme } from '@openagentinbox/shared'
import { Globe, Monitor, Moon, Sun } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { usePreferences } from '@/lib/preferences'
import { Button } from './ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from './ui/dropdown-menu'

export function LanguageSwitcher({ persist = true, compact = false }: { persist?: boolean; compact?: boolean }) {
  const { t } = useTranslation()
  const { locale, setLocale } = usePreferences()

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size={compact ? 'icon-sm' : 'sm'} aria-label={t('settings.languageLabel')}>
          <Globe className="size-4" />
          {!compact && <span className="text-xs">{t(`locales.${locale}`)}</span>}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {SUPPORTED_LOCALES.map((code: Locale) => (
          <DropdownMenuItem
            key={code}
            onSelect={() => setLocale(code, persist)}
            className={locale === code ? 'bg-accent font-medium' : undefined}
          >
            {t(`locales.${code}`)}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const THEME_OPTIONS: readonly Theme[] = ['system', 'light', 'dark']

export function ThemeSwitcher({ persist = true, compact = false }: { persist?: boolean; compact?: boolean }) {
  const { t } = useTranslation()
  const { theme, setTheme } = usePreferences()
  const Icon = theme === 'dark' ? Moon : theme === 'light' ? Sun : Monitor

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size={compact ? 'icon-sm' : 'sm'} aria-label={t('theme.label')}>
          <Icon className="size-4" />
          {!compact && <span className="text-xs">{t(`theme.${theme}`)}</span>}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {THEME_OPTIONS.map((mode) => {
          const ItemIcon = mode === 'dark' ? Moon : mode === 'light' ? Sun : Monitor
          return (
            <DropdownMenuItem
              key={mode}
              onSelect={() => setTheme(mode, persist)}
              className={theme === mode ? 'bg-accent font-medium' : undefined}
            >
              <ItemIcon className="size-3.5" />
              <span>{t(`theme.${mode}`)}</span>
            </DropdownMenuItem>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
