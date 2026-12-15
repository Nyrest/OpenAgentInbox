import { expect, test } from 'bun:test'
import { createI18n } from '@openagentinbox/i18n'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterContextProvider } from '@tanstack/react-router'
import { renderToStaticMarkup } from 'react-dom/server'
import { I18nextProvider } from 'react-i18next'
import { ToastProvider } from '@/components/ui/toast'
import { TooltipProvider } from '@/components/ui/tooltip'
import { PreferencesProvider } from '@/lib/preferences'
import { linkedProviderId, RecordsStep, ServiceChoice, type DomainSetupView } from './domain-setup'

test('selects a single linked service and never defaults a legacy split domain to one of its routes', () => {
  expect(linkedProviderId({ receiveProviderId: 'a', sendProviderId: 'a' })).toBe('a')
  expect(linkedProviderId({ receiveProviderId: null, sendProviderId: 'a' })).toBe('a')
  expect(linkedProviderId({ receiveProviderId: 'a', sendProviderId: null })).toBe('a')
  expect(linkedProviderId({ receiveProviderId: 'a', sendProviderId: 'b' })).toBeUndefined()
  expect(linkedProviderId({ receiveProviderId: null, sendProviderId: null })).toBeNull()
})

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
          connections={[]}
          selected={selected}
          onSelect={() => {}}
          service={linkedService}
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
  expect(render(null, null)).toContain(i18n.t('domains.services.addProvider'))
})

test('lets onboarding proceed once DNS is ready and Cloudflare only needs an address', () => {
  const i18n = createI18n('en')
  const queryClient = new QueryClient()
  const now = new Date()
  const view: DomainSetupView = {
    domain: {
      id: 'domain', organizationId: 'organization', name: 'agents.example.com', status: 'verified',
      providerId: 'cloudflare', receiveProviderId: 'cloudflare', sendProviderId: null, cloudflareZoneId: 'zone', dnsConnected: false,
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
            <ToastProvider>
              <RecordsStep variant="page" organizationId={view.domain.organizationId} view={view}
                onView={() => {}} onContinue={() => {}} onClose={() => {}} />
            </ToastProvider>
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
  view.automation = { provider: 'cloudflare', state: 'ready', tokenUrl: '' }
  const waiting = render()
  expect(waiting.match(continueButton)?.[0]).toContain(' disabled=""')
  expect(waiting).not.toContain('route1.mx.cloudflare.net')
  expect(waiting).not.toContain(i18n.t('domains.automatic.button'))
  view.services.receiving!.reason = 'cloudflareRoutingOff'
  const automatic = render()
  expect(automatic).toContain(i18n.t('providers.automaticSetup'))
  expect(automatic).not.toContain('https://dash.cloudflare.com/')
  view.manual = true
  view.services.receiving!.reason = 'cloudflareRoutingChoice'
  const manual = render()
  expect(manual).toContain('route1.mx.cloudflare.net')
  expect(manual).toContain(renderToStaticMarkup(i18n.t('domains.service.manualRoutingCheck')))
  expect(manual).not.toContain(i18n.t('providerSetup.cloudflare.routingAddresses'))
  expect(manual).not.toContain(i18n.t('providers.automaticSetup'))
  view.services.receiving!.reason = 'awaitingInboundTest'
  view.records[0]!.state = 'ok'
  for (const driver of ['resend', 'ses', 'cloudflare'] as const) {
    view.services.receiving!.driver = driver
    const testing = render()
    expect(testing).toContain(i18n.t('domains.service.awaitingInboundTest'))
    expect(testing.match(continueButton)?.[0]).not.toContain(' disabled=""')
    expect(testing).not.toContain(i18n.t('domains.records.readyTitle', { domain: view.domain.name }))
  }
  view.records[0]!.state = 'missing'
  expect(render().match(continueButton)?.[0]).toContain(' disabled=""')
  view.manual = false
  view.services.receiving!.reason = 'cloudflareRoutingOff'
  view.services.receiving!.requiresDashboard = true
  expect(render()).toContain('https://dash.cloudflare.com/')
  expect(render()).not.toContain(i18n.t('providers.automaticSetup'))
  view.services.sending = { ...view.services.receiving!, role: 'send', reason: 'cloudflareManagesSending' }
  view.services.receiving = null
  expect(render()).toContain('https://dash.cloudflare.com/')
  expect(render()).not.toContain(i18n.t('providers.automaticSetup'))
})
