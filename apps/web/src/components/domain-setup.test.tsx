import { expect, test } from 'bun:test'
import { createI18n } from '@openagentinbox/i18n'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterContextProvider } from '@tanstack/react-router'
import { renderToStaticMarkup } from 'react-dom/server'
import { I18nextProvider } from 'react-i18next'
import { ToastProvider } from '@/components/ui/toast'
import { TooltipProvider } from '@/components/ui/tooltip'
import { PreferencesProvider } from '@/lib/preferences'
import { DnsChangeReview, RecordsStep, SendingRecordsNotice, type DomainSetupView } from './domain-setup'
import { DomainUsage } from './domain-usage'
import { selectConnectedAccount, ServiceChoice, serviceLinkInput } from './domain-account-picker'
import { ReceivingOnlyButton } from './mail-onboarding'
import { DeliveryFeedback, SubaddressChip } from './delivery-feedback'

const i18n = createI18n('en')
const root = createRootRoute()
const router = createRouter({
  routeTree: root.addChildren(['/domains', '/inboxes'].map(path => createRoute({ getParentRoute: () => root, path }))),
  history: createMemoryHistory(),
})
const renderUi = (ui: React.ReactNode) => renderToStaticMarkup(
  <RouterContextProvider router={router}>
    <I18nextProvider i18n={i18n}>{ui}</I18nextProvider>
  </RouterContextProvider>,
)

test('the sending picker hides the receiving fallback and rejects a receive-only account', () => {
  const selection = { receive: null, send: 'existing' }
  const account = { id: 'inbound', capabilities: { receive: true, send: false, deliveryEvents: false } }
  expect(selectConnectedAccount(selection, 'send', account)).toEqual(selection)
  expect(selectConnectedAccount(selection, 'receive', account)).toEqual({ ...selection, receive: account.id })
  for (const state of ['missing', 'unavailable'] as const) {
    const render = (receive: boolean) => renderUi(
      <ReceivingOnlyButton roles={{ receive, send: true }} disabled={false} onClick={() => {}}
        check={{ status: 'incomplete', checks: [{ key: 'token', state: 'pass' }, { key: 'sending', state }] }} />,
    )
    expect(render(false)).toBe('')
    expect(render(true)).toContain(i18n.t('onboarding.connect.receiveOnly'))
  }
})

test('the sending picker keeps the receiver and includes an explicit sending override or disconnect', () => {
  const account = { id: 'smtp', name: 'Marketing account', driver: 'resend', enabled: true,
    capabilities: { receive: false, send: true, deliveryEvents: true } } as const
  const selection = { receive: 'cf', send: account.id }
  const render = (enabled: boolean) => renderUi(
    <ServiceChoice connections={[{ ...account, enabled }]} selection={selection} role="send"
      onSelect={() => {}} onConnect={() => {}} disabled={false} />,
  )
  const markup = render(true)
  expect(markup).toContain('role="combobox"')
  expect(markup).toContain(account.name)
  expect(markup).toContain(i18n.t('domains.services.addProvider'))
  expect(markup).not.toContain(i18n.t('domains.services.turnedOff'))
  expect(render(false)).toContain(i18n.t('domains.services.turnedOff'))
  expect(serviceLinkInput(selection, false)).toEqual({ providerId: 'cf', sendProviderId: 'smtp', manual: false })
  expect(serviceLinkInput({ ...selection, send: null }, true)).toEqual({ providerId: 'cf', sendProviderId: null, manual: true })
  expect(serviceLinkInput({ ...selection, receive: null }, true)).toEqual({ providerId: null, sendProviderId: 'smtp', manual: true })
})

test('account cards group domains with both roles and offer an unused account a domain action', () => {
  const markup = renderUi(<DomainUsage domains={[
    { id: 'one', name: 'example.com', role: 'receive' },
    { id: 'one', name: 'example.com', role: 'send' },
    { id: 'two', name: 'example.org', role: 'send' },
  ]} />)
  expect(markup).toContain('Used by 2 domains')
  expect(markup.match(/example\.com/g)).toHaveLength(1)
  expect(markup.match(/Sending/g)).toHaveLength(2)
  expect(markup).toContain('Receiving')
  const unused = renderUi(<DomainUsage domains={[]} />)
  expect(unused).toContain(i18n.t('providers.unused'))
  expect(unused).toContain('href="/domains?add=true"')
})

test('only a current Cloudflare failure shows a rejection with collapsed technical details', () => {
  const limited = renderUi(<DeliveryFeedback status="failed" responseCode="cloudflare:10208" />)
  expect(limited).toContain(renderToStaticMarkup(i18n.t('domains.service.verifiedOnly')))
  expect(limited).toContain(i18n.t('common.technicalDetails'))
  expect(limited).toMatch(/<details[^>]*><summary[^>]*>.*<\/summary>.*cloudflare:10208.*<\/details>/)
  expect(limited).not.toContain(' open=""')
  const rejected = renderUi(<DeliveryFeedback status="failed" responseCode="cloudflare:409" />)
  expect(rejected).toContain(i18n.t('domains.service.rejected'))
  expect(rejected).toContain('cloudflare:409')
  expect(renderUi(<DeliveryFeedback status="failed" responseCode="unrelated" />)).toBe('')
  for (const status of ['sent', 'delivered', 'accepted', 'queued', 'sending', 'bounced']) {
    expect(renderUi(<DeliveryFeedback status={status} responseCode="cloudflare:429" />)).toBe('')
  }
  const retry = renderUi(<DeliveryFeedback status="queued" deliveryIssue={{ state: 'retrying' }} />)
  expect(retry).toContain(i18n.t('domains.service.retrying'))
  expect(retry).not.toContain('cloudflare:429')
  expect(retry).not.toContain('role="alert"')
})

test('plus tags retain their case and punctuation', () => {
  expect(renderUi(<SubaddressChip tag="Case+2" />)).toContain('+Case+2')
  expect(renderUi(<SubaddressChip tag={null} />)).toBe('')
})

function setupFixture() {
  const queryClient = new QueryClient()
  const now = new Date()
  const view: DomainSetupView = {
    native: [],
    domain: {
      subaddressing: true,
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

  const render = () => renderUi(
    <QueryClientProvider client={queryClient}>
      <PreferencesProvider initialLocale="en" initialTheme="system" initialTimezone="UTC">
        <TooltipProvider>
          <ToastProvider>
            <RecordsStep variant="page" organizationId={view.domain.organizationId} view={view}
              onView={() => {}} onContinue={() => {}} onClose={() => {}} onSuggestSubdomain={() => {}} />
          </ToastProvider>
        </TooltipProvider>
      </PreferencesProvider>
    </QueryClientProvider>,
  )
  return { render, view, queryClient }
}

test('two lanes group native rows, fixes and workspace address usage by role', () => {
  const { render, view, queryClient } = setupFixture()
  queryClient.setQueryData(['inboxes', 'organization', 'domain-usage', 'domain'], {
    inboxes: 2, active: 1, aliases: 3, catchAll: 'postmaster@example.com',
  })
  view.services.sending = { ...view.services.receiving!, role: 'send', name: 'Outgoing', reason: undefined }
  const dashboardUrl = 'https://dash.cloudflare.com/?to=/:account/:zone/dns/records'
  view.native = [
    { role: 'receive', provider: 'cloudflare', key: 'addressRules', value: 7, state: 'ok' },
    { role: 'receive', provider: 'cloudflare', key: 'subaddressing', state: 'action', fix: 'auto' },
    { role: 'receive', provider: 'cloudflare', key: 'catchAllTarget', state: 'notNeeded' },
    { role: 'send', provider: 'cloudflare', key: 'dmarc', state: 'unknown' },
    { role: 'send', provider: 'cloudflare', key: 'recipientMode', value: 'verified_only', state: 'action', fix: 'dashboard', dashboardUrl },
  ]
  const html = render()
  const [receiving, sending] = html.split('<section aria-label="Sending"')
  expect(receiving).toContain('<section aria-label="Receiving"')
  expect(receiving).toContain('7 of 200 used')
  expect(receiving).toContain('Not needed')
  expect(receiving).toContain('Set up')
  expect(receiving).toContain('2 inboxes')
  expect(receiving).toContain('3 aliases')
  expect(receiving).toContain('postmaster@example.com')
  expect(receiving).toContain('role="switch"')
  expect(sending).toContain('Outgoing')
  expect(sending).toContain('DMARC record')
  expect(sending).toContain('Unknown')
  expect(sending).toContain(dashboardUrl)
  expect(sending).toContain(renderToStaticMarkup(i18n.t('domains.service.verifiedOnly')))
  expect(sending).toContain(i18n.t('domains.service.sendElsewhere'))
  expect(sending).not.toContain('verified_only')
  view.native.at(-1)!.value = 'arbitrary'
  expect(render()).not.toContain(renderToStaticMarkup(i18n.t('domains.service.verifiedOnly')))
})

test('plus guidance follows the switch and a restricted Cloudflare setting only links to the dashboard', () => {
  const { view, render } = setupFixture()
  const dashboardUrl = 'https://dash.cloudflare.com/?to=/:account/:zone/email/routing'
  view.native = [{ key: 'subaddressing', provider: 'cloudflare', role: 'receive', state: 'action', fix: 'dashboard', dashboardUrl }]
  const html = render()
  const hint = i18n.t('domains.services.plusHint', { domain: view.domain.name })
  expect(html).toContain(hint)
  expect(html).toContain(i18n.t('domains.services.plusPending'))
  expect(html).toContain(dashboardUrl)
  expect(html).not.toContain(i18n.t('domains.native.fix'))
  view.native[0]!.state = 'ok'
  expect(render()).not.toContain(i18n.t('domains.services.plusPending'))
  view.domain.subaddressing = false
  expect(render()).not.toContain(hint)
})

test('DNS review separates new records, existing changes and zone-only consent', () => {
  const { view } = setupFixture()
  view.services.sending = { ...view.services.receiving!, role: 'send', reason: 'cloudflareManagesSending' }
  const after = { type: 'MX', name: view.domain.name, content: 'route.example.com', priority: 20, ttl: 60 } as const
  const add = { action: 'create', vendorManaged: true, after } as const
  const added = renderUi(<DnsChangeReview changes={[add]} view={view} enableSubaddressing={false} />)
  expect(added).toContain(i18n.t('domains.review.addTitle'))
  expect(added).toContain(i18n.t('domains.review.addDescription', { domain: view.domain.name }))
  expect(added).toContain(i18n.t('domains.review.managedSending'))
  expect(added).not.toContain(i18n.t('domains.review.title'))
  expect(added).toContain('TTL 60')
  expect(added).toContain('Priority 20')
  view.services.sending = null
  const before = { ...after, id: 'one', content: 'old.example.com', ttl: 300 }
  for (const action of ['delete', 'update'] as const) {
    const mixed = renderUi(<DnsChangeReview changes={[add, { action, before, after }]} view={view} enableSubaddressing />)
    expect(mixed).toContain(i18n.t('domains.review.title'))
    expect(mixed).toContain(i18n.t('domains.services.zoneConfirm'))
    expect(mixed).toContain('TTL 300')
    expect(mixed).toContain('old.example.com')
    expect(mixed).not.toContain(i18n.t('domains.review.managedSending'))
  }
  const zone = renderUi(<DnsChangeReview changes={[]} view={view} enableSubaddressing />)
  expect(zone).toContain(i18n.t('domains.services.zoneConfirm'))
  expect(zone).not.toContain(i18n.t('domains.review.addTitle'))
  expect(zone).not.toContain(i18n.t('domains.review.title'))
})

test('adjusted and review outcomes show provisioned values even after the DNS step is ready', () => {
  const record = { type: 'TXT', name: 'key.example.com', content: 'actual-value', ttl: 120 } as const
  for (const needsReview of [false, true]) {
    const html = renderUi(<SendingRecordsNotice records={[record]} needsReview={needsReview} adjusted />)
    expect(html).toContain(i18n.t(needsReview ? 'domains.review.needsReview' : 'domains.review.adjusted'))
    expect(html).toContain(i18n.t('domains.review.adjusted'))
    expect(html).toContain('actual-value')
    expect(html).toContain('TTL 120')
  }
  const unknown = renderUi(<SendingRecordsNotice records={[]} needsReview adjusted />)
  expect(unknown).not.toContain('<ul')
  expect(unknown).not.toContain(i18n.t('domains.review.adjusted'))
})

test('managed routing exposes both address choices and requires an explicit replacement for an existing catch-all', () => {
  const { view, render } = setupFixture()
  view.native = ['routingMode', 'catchAllTarget'].map(key => ({
    key, provider: 'cloudflare', role: 'receive', state: 'action', fix: 'auto',
  }))
  view.services.receiving!.reason = 'cloudflareRoutingChoice'
  expect(render()).toContain(i18n.t('providerSetup.cloudflare.routingAddresses'))
  expect(render()).toContain(i18n.t('providerSetup.cloudflare.routingAll'))
  view.services.receiving!.reason = 'cloudflareCatchAllConflict'
  view.services.receiving!.message = 'existing@example.org'
  const conflict = render()
  expect(conflict).toContain('existing@example.org')
  expect(conflict).toContain(i18n.t('providerSetup.cloudflare.confirmReplace'))
  expect(conflict).not.toContain(i18n.t('providerSetup.cloudflare.routingAll'))
})

test('specific routing and sending reasons show actionable guidance and preview codes', () => {
  const { render, view } = setupFixture()
  for (const reason of ['cloudflareSubdomainLiteralOnly', 'cloudflareRuleLimit', 'cloudflareNonCloudflareMx', 'cloudflareDomainLimit'] as const) {
    view.services.receiving!.reason = reason
    const html = render()
    expect(html).toContain(i18n.t(`domains.service.${reason}`, { domain: view.domain.name }))
    if (reason === 'cloudflareNonCloudflareMx') expect(html).toContain(i18n.t('domains.service.useSubdomain'))
  }
  view.services.sending = { ...view.services.receiving!, role: 'send', reason: 'cloudflareSendingPreview', previewErrors: ['spf.conflict', 'dkim.missing'] }
  const html = render()
  expect(html).toContain(i18n.t('domains.service.cloudflareSendingPreview'))
  expect(html).toContain(i18n.t('common.technicalDetails'))
  expect(html).toMatch(/<details[^>]*><summary[^>]*>.*<\/summary>.*spf.conflict.*dkim.missing.*<\/details>/)
})

test('lets onboarding proceed once DNS is ready and Cloudflare only needs an address', () => {
  const { view, render } = setupFixture()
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
