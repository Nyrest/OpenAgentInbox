import { createI18n, resources } from '@openagentinbox/i18n'
import { HeadContent, Scripts, createRootRoute } from '@tanstack/react-router'
import { useMemo, type ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { getShellPreferences } from '../server/auth.functions'
import appCss from '../styles/app.css?url'

export const Route = createRootRoute({
  loader: () => getShellPreferences(),
  head: () => ({
    meta: [
      {
        charSet: 'utf-8',
      },
      {
        name: 'viewport',
        content: 'width=device-width, initial-scale=1',
      },
      {
        title: resources.en.translation.app.name,
      },
    ],
    links: [
      {
        rel: 'stylesheet',
        href: appCss,
      },
    ],
  }),
  shellComponent: RootDocument,
})

function RootDocument({ children }: { children: ReactNode }) {
  const preferences = Route.useLoaderData()
  const locale = preferences?.locale ?? 'en'
  const i18n = useMemo(() => createI18n(locale), [locale])
  return (
    <html lang={locale} data-theme={preferences?.theme ?? 'system'}>
      <head>
        <HeadContent />
      </head>
      <body>
        <I18nextProvider i18n={i18n}>{children}</I18nextProvider>

        <Scripts />
      </body>
    </html>
  )
}
