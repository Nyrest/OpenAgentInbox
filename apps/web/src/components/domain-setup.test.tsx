import { expect, test } from 'bun:test'
import { createI18n } from '@openagentinbox/i18n'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterContextProvider } from '@tanstack/react-router'
import { renderToStaticMarkup } from 'react-dom/server'
import { I18nextProvider } from 'react-i18next'
import { ServiceChoice } from './domain-setup'

test('keeps the provider selector available when the linked provider is disabled', () => {
  const i18n = createI18n('en')
  const rootRoute = createRootRoute()
  const providers = createRoute({ getParentRoute: () => rootRoute, path: '/providers' })
  const router = createRouter({ routeTree: rootRoute.addChildren([providers]), history: createMemoryHistory() })
  const service = { id: 'linked-provider', name: 'Linked provider', driver: 'resend', role: 'send', status: 'error' } as const
  const render = (selected: string | null, linkedService: typeof service | null = service) => renderToStaticMarkup(
    <RouterContextProvider router={router}>
      <I18nextProvider i18n={i18n}>
        <ServiceChoice
          role="send"
          domain="example.com"
          connections={[]}
          selected={selected}
          onSelect={() => {}}
          service={linkedService}
          onCheck={() => {}}
        />
      </I18nextProvider>
    </RouterContextProvider>,
  )

  const linked = render(service.id)
  expect(linked).toContain('role="combobox"')
  expect(linked).toContain(service.name)
  expect(linked).toContain(i18n.t('domains.services.turnedOff'))
  expect(linked).not.toContain(i18n.t('domains.services.noSendProvider'))
  const unlinked = render(null)
  expect(unlinked).toContain('role="combobox"')
  expect(unlinked).toContain(i18n.t('domains.services.none'))
  expect(render(null, null)).toContain(i18n.t('domains.services.noSendProvider'))
})
