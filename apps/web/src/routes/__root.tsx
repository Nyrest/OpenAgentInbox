import { createI18n, resources } from '@openagentinbox/i18n'
import { queryOptions, type QueryClient } from '@tanstack/react-query'
import { HeadContent, Scripts, createRootRouteWithContext, redirect } from '@tanstack/react-router'
import { useMemo, type ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { ToastProvider } from '@/components/ui/toast'
import { TooltipProvider } from '@/components/ui/tooltip'
import { PreferencesProvider } from '@/lib/preferences'
import { TopLoadingBar } from '@/components/top-loading-bar'
import { readSession } from '@/lib/queries/session'
import { getInitialSetupStatus } from '@/server/initial-setup.functions'
import appCss from '../styles/app.css?url'

const setupStatus = queryOptions({
  queryKey: ['initial-setup'],
  queryFn: () => getInitialSetupStatus(),
  staleTime: query => query.state.data?.needsAdmin ? 0 : Infinity,
  gcTime: Infinity,
})

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  beforeLoad: async ({ context, location }) => {
    const pathname = location.pathname.replace(/\/$/, '')
    if (pathname === '/favicon.svg' || /^\/(?:api|assets|mcp|webhooks|\.well-known)(?:\/|$)/.test(pathname)) return

    const { needsAdmin } = await context.queryClient.fetchQuery(setupStatus)
    if (needsAdmin && pathname !== '/welcome') throw redirect({ to: '/welcome' })
    if (!needsAdmin && pathname === '/welcome') throw redirect({ to: '/login' })
  },
  loader: async ({ context }) => (await readSession(context.queryClient)).preferences,
  head: () => ({
    meta: [
      { charSet: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1' },
      { title: resources.en.translation.app.name },
    ],
    links: [
      { rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg' },
      { rel: 'preconnect', href: 'https://fonts.googleapis.com' },
      { rel: 'preconnect', href: 'https://fonts.gstatic.com', crossOrigin: 'anonymous' },
      {
        rel: 'stylesheet',
        href: 'https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700&family=Inter:opsz,wght@14..32,400..700&family=JetBrains+Mono:wght@400;500&display=swap',
      },
      { rel: 'stylesheet', href: appCss },
    ],
  }),
  shellComponent: RootDocument,
})

function RootDocument({ children }: { children: ReactNode }) {
  const preferences = Route.useLoaderData()
  const locale = preferences?.locale ?? 'en'
  const theme = preferences?.theme ?? 'system'
  const accent = preferences?.accent ?? 'indigo'
  const timezone = preferences?.timezone ?? null
  const loadRemoteImages = preferences?.loadRemoteImages ?? false
  const i18n = useMemo(() => createI18n(locale), [locale])

  return (
    <html lang={locale} data-theme={theme} data-accent={accent} className={theme === 'dark' ? 'dark' : undefined}>
      <head>
        <HeadContent />
      </head>
      <body className="min-h-screen bg-background text-foreground antialiased">
        <I18nextProvider i18n={i18n}>
          <PreferencesProvider
            userId={preferences?.userId}
            initialLocale={locale}
            initialTheme={theme}
            initialAccent={accent}
            initialTimezone={timezone}
            initialLoadRemoteImages={loadRemoteImages}
          >
            <TooltipProvider>
              <TopLoadingBar />
              <ToastProvider>{children}</ToastProvider>
            </TooltipProvider>
          </PreferencesProvider>
        </I18nextProvider>
        <Scripts />
      </body>
    </html>
  )
}
