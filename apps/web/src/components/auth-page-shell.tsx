import { Plug, ShieldCheck, Sparkles, Terminal } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { BrandLogo, TintedIcon } from '@/components/brand-icons'
import { LanguageSwitcher, ThemeSwitcher } from '@/components/preference-controls'
import { Badge } from '@/components/ui/badge'

export function AuthPageShell({ children, route }: { children: ReactNode; route: 'login' | 'welcome' | 'reset-password' }) {
  const { t } = useTranslation()

  return (
    <div className="min-h-screen grid lg:grid-cols-12 bg-background" data-route={route}>
      {/* Left Brand Showcase (Desktop) */}
      <section className="hidden lg:flex lg:col-span-6 xl:col-span-7 flex-col justify-between p-10 xl:p-14 border-r bg-sidebar">
        <div className="flex items-center gap-3">
          <BrandLogo size="md" />
          <span className="font-semibold text-base">{t('app.name')}</span>
        </div>

        <div className="max-w-xl space-y-7">
          <div className="space-y-3">
            <Badge variant="default" className="gap-1.5 px-2.5 py-1">
              <Sparkles className="size-3" />
              <span>{t('app.tagline')}</span>
            </Badge>
            <h1 className="text-3xl xl:text-4xl leading-tight text-foreground">
              {t('auth.heroTitle')}
            </h1>
            <p className="text-sm xl:text-base text-muted-foreground leading-relaxed">
              {t('auth.heroSubtitle')}
            </p>
          </div>

          <div className="space-y-3">
            <div className="flex items-start gap-3 rounded-lg border bg-card p-3.5 animate-card-in stagger-1">
              <TintedIcon icon={Plug} tone="primary" size="sm" />
              <p className="text-sm text-foreground/90 leading-relaxed">{t('auth.highlights.providers')}</p>
            </div>
            <div className="flex items-start gap-3 rounded-lg border bg-card p-3.5 animate-card-in stagger-2">
              <TintedIcon icon={ShieldCheck} tone="primary" size="sm" />
              <p className="text-sm text-foreground/90 leading-relaxed">{t('auth.highlights.security')}</p>
            </div>
            <div className="flex items-start gap-3 rounded-lg border bg-card p-3.5 animate-card-in stagger-3">
              <TintedIcon icon={Terminal} tone="primary" size="sm" />
              <p className="text-sm text-foreground/90 leading-relaxed">{t('auth.highlights.mcp')}</p>
            </div>
          </div>
        </div>

        <div className="text-xs text-muted-foreground">
          {t('app.name')} · REST API · Streamable HTTP MCP · OAuth 2.1
        </div>
      </section>

      {/* Right Form Column */}
      <div className="lg:col-span-6 xl:col-span-5 flex flex-col">
        <header className="flex items-center justify-between px-4 sm:px-6 h-14">
          <div className="flex lg:hidden items-center gap-2 font-semibold text-sm">
            <BrandLogo size="sm" />
            <span>{t('app.name')}</span>
          </div>
          <div className="flex items-center gap-1 ml-auto">
            <LanguageSwitcher persist={false} />
            <ThemeSwitcher persist={false} compact />
          </div>
        </header>

        <main className="flex-1 flex items-center justify-center p-4 sm:p-8">
          {children}
        </main>
      </div>
    </div>
  )
}
