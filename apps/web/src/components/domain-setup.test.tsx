import { expect, test } from 'bun:test'
import { createI18n } from '@openagentinbox/i18n'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterContextProvider } from '@tanstack/react-router'
import { renderToStaticMarkup } from 'react-dom/server'
import { I18nextProvider } from 'react-i18next'
import { TooltipProvider } from '@/components/ui/tooltip'
import { PreferencesProvider } from '@/lib/preferences'
import { RecordsStep, ServiceChoice, type DomainSetupView } from './domain-setup'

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

test('lets onboarding proceed once DNS is ready and Cloudflare only needs an address', () => {
  const i18n = createI18n('en')
  const queryClient = new QueryClient()
  const now = new Date()
  const view: DomainSetupView = {
    domain: {
      id: 'domain', organizationId: 'organization', name: 'agents.example.com', status: 'verified',
      receiveProviderId: 'cloudflare', sendProviderId: null, cloudflareZoneId: 'zone', dnsConnected: false,
      createdAt: now, updatedAt: now, lastVerifiedAt: now,
    },
    ready: false, connections: [], automation: null, replacesMailHost: false, dnsHost: null, mailHost: null,
    services: {
      receiving: { id: 'cloudflare', name: 'Cloudflare', driver: 'cloudflare', role: 'receive', status: 'pending', reason: 'cloudflareAwaitingAddresses' },
      sending: null,
    },
    records: [{ id: 'mx', name: 'agents.example.com', host: '@', type: 'MX', group: 'receiving', purpose: 'receiving',
      provider: 'cloudflare', value: 'route1.mx.cloudflare.net', priority: 10, state: 'ok', current: [], optional: false }],
  }
  const render = () => renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <PreferencesProvider initialLocale="en" initialTheme="system" initialTimezone="UTC">
          <TooltipProvider>
            <RecordsStep variant="page" organizationId={view.domain.organizationId} view={view}
              onView={() => {}} onContinue={() => {}} onClose={() => {}} />
          </TooltipProvider>
        </PreferencesProvider>
      </I18nextProvider>
    </QueryClientProvider>,
  )
  const continueButton = new RegExp(`<button[^>]*>${i18n.t('common.continue')}</button>`)
  const markup = render()
  expect(markup).toContain(i18n.t('domains.service.cloudflareAwaitingAddresses'))
  expect(markup.match(continueButton)?.[0]).not.toContain(' disabled=""')
  view.records[0]!.state = 'missing'
  expect(render().match(continueButton)?.[0]).toContain(' disabled=""')
})
