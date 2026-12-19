import { expect, test } from 'bun:test'
import { createI18n, resources, type Locale } from '@openagentinbox/i18n'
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
import { ProviderStatus } from './provider-status'

const i18n = createI18n('en')
const root = createRootRoute()
const router = createRouter({
  routeTree: root.addChildren(['/domains', '/inboxes'].map(path => createRoute({ getParentRoute: () => root, path }))),
  history: createMemoryHistory(),
})
const renderUi = (ui: React.ReactNode, translations = i18n) => renderToStaticMarkup(
  <RouterContextProvider router={router}>
    <I18nextProvider i18n={translations}>{ui}</I18nextProvider>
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
  expect(serviceLinkInput({ ...selection, send: null }, false)).toEqual({ providerId: 'cf', sendProviderId: null, manual: false })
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

test('only a current failure shows a rejection with collapsed technical details', () => {
  const limited = renderUi(<DeliveryFeedback status="failed" responseCode="cloudflare:10208" />)
  expect(limited).toContain(renderToStaticMarkup(i18n.t('domains.service.verifiedOnly')))
  expect(limited).toContain(i18n.t('common.technicalDetails'))
  expect(limited).toMatch(/<details[^>]*><summary[^>]*>.*<\/summary>.*cloudflare:10208.*<\/details>/)
  expect(limited).not.toContain(' open=""')
  const rejected = renderUi(<DeliveryFeedback status="failed" responseCode="cloudflare:409" />)
  expect(rejected).toContain(i18n.t('domains.service.rejected'))
  expect(rejected).toContain('cloudflare:409')
  const schema = renderUi(<DeliveryFeedback status="failed" responseCode="cloudflare:10001" responseDetail="Invalid <sender>" />)
  expect(schema).toContain('cloudflare:10001: Invalid &lt;sender&gt;')
  const permission = renderUi(<DeliveryFeedback status="failed" responseCode="cloudflare:10102" />)
  expect(permission).toContain(i18n.t('domains.service.cloudflareSendingPermission'))
  expect(permission).toContain('email.sending.error.authentication.forbidden')
  expect(renderUi(<DeliveryFeedback status="failed" responseCode="403" responseDetail="Not allowed" />)).toContain('403: Not allowed')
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

function setupFixture(locale: Locale = 'en') {
  const queryClient = new QueryClient()
  const translations = locale === 'en' ? i18n : createI18n(locale)
  const now = new Date()
  const view: DomainSetupView = {
    get progress() {
      const required = this.records.filter(row => !row.optional)
      return { total: required.length, verified: required.filter(row => row.state === 'ok').length }
    },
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
      <PreferencesProvider initialLocale={locale} initialTheme="system" initialTimezone="UTC">
        <TooltipProvider>
          <ToastProvider>
            <RecordsStep variant="page" organizationId={view.domain.organizationId} view={view}
              onView={() => {}} onContinue={() => {}} onClose={() => {}} onSuggestSubdomain={() => {}} />
          </ToastProvider>
        </TooltipProvider>
      </PreferencesProvider>
    </QueryClientProvider>, translations,
  )
  return { render, view, queryClient, translations }
}

for (const locale of ['en', 'zh-CN'] as const) {
  test(`provider status and receiving lane explain each Worker issue in ${locale} with collapsed codes`, () => {
    const { render, view, translations } = setupFixture(locale)
    const { worker, workerIssues, action } = resources[locale].translation.domains.native
    for (const [workerIssue, explanation] of [
      ['worker_customized', workerIssues.customized],
      ['worker_download_failed', workerIssues.downloadFailed],
      ['worker_upload_failed', workerIssues.uploadFailed],
    ] as const) {
      view.services.receiving = { ...view.services.receiving!, status: 'action', reason: undefined, workerIssue }
      const status = renderUi(<ProviderStatus provider={{ enabled: true, health: 'unhealthy', workerIssue }} />, translations)
      expect(status).toContain(action)
      for (const html of [status, render()]) {
        const visible = html.replace(/<details\b[^>]*>.*?<\/details>/gs, '')
        expect(visible).toContain(worker)
        expect(visible).toContain(renderToStaticMarkup(explanation))
        expect(visible).not.toContain(workerIssue)
        expect(html).toMatch(new RegExp(`<details(?![^>]*\\bopen)[^>]*>.*?<code[^>]*>${workerIssue}</code>.*?</details>`))
        expect(html).toContain(translations.t('common.technicalDetails'))
      }
    }
  })
}

test('receiving lane identifies the app host and offers the WAF rule only for challenges', () => {
  const host = 'app.example.org'
  const rule = renderToStaticMarkup('starts_with(http.request.uri.path, "/webhooks/providers/")')
  const docs = 'https://developers.cloudflare.com/waf/custom-rules/skip/'
  for (const locale of ['en', 'zh-CN', 'zh-TW', 'ja', 'es'] as const) {
    const { view, render, translations } = setupFixture(locale)
    view.services.receiving!.status = 'action'
    for (const issue of ['challenged', 'unreachable'] as const) {
      view.native = [{ key: 'webhookEndpoint', role: 'receive', provider: 'cloudflare', state: 'action', issue, host }]
      const html = render()
      expect(html).toContain(translations.t('domains.native.webhookEndpoint'))
      expect(html).toContain(renderToStaticMarkup(translations.t(`domains.native.webhookIssues.${issue}`, { host })))
      expect(html.includes(rule)).toBe(issue === 'challenged')
      expect(html.includes(docs)).toBe(issue === 'challenged')
      const continueButton = new RegExp(`<button[^>]*>${translations.t('common.continue')}</button>`)
      expect(html.match(continueButton)?.[0]).toContain(' disabled=""')
    }
  }
})

test('unknown Worker codes keep generic guidance and collapsed diagnostics', () => {
  const { view, render } = setupFixture()
  const workerIssue = 'worker_future_issue' as NonNullable<typeof view.services.receiving>['workerIssue']
  view.services.receiving = { ...view.services.receiving!, status: 'action', reason: undefined, workerIssue }
  const status = renderUi(<ProviderStatus provider={{ enabled: true, health: 'unhealthy', workerIssue }} />)
  expect(status).toContain(i18n.t('domains.native.action'))
  for (const html of [status, render()]) {
    expect(html).toContain(i18n.t('domains.native.worker'))
    expect(html).toMatch(/<details(?![^>]*\bopen)[^>]*>.*worker_future_issue.*<\/details>/)
    expect(html).not.toContain('domains.native.workerIssues')
    for (const explanation of Object.values(resources.en.translation.domains.native.workerIssues)) {
      expect(html).not.toContain(renderToStaticMarkup(explanation))
    }
  }
})

test('two lanes group native rows, fixes and workspace address usage by role', () => {
  const { render, view, queryClient } = setupFixture()
  queryClient.setQueryData(['inboxes', 'organization', 'domain-usage', 'domain'], {
    inboxes: 2, active: 1, aliases: 3, catchAll: 'postmaster@example.com',
  })
  view.services.sending = { ...view.services.receiving!, role: 'send', name: 'Outgoing', reason: undefined }
  const dashboardUrl = 'https://dash.cloudflare.com/?to=/:account/:zone/dns/records'
  view.plusApproval = { providerId: 'cloudflare', zoneId: 'zone' }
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

test('DNS-only review distinguishes additions from changes to existing records', () => {
  const { view } = setupFixture()
  const after = { type: 'TXT', name: 'example.com', content: 'v=spf1 -all' } as const
  const before = { ...after, id: 'old', content: 'v=spf1 ~all' }
  expect(renderUi(<DnsChangeReview view={view} changes={[{ action: 'create', after }]} />)).toContain(i18n.t('domains.review.addTitle'))
  const mixed = renderUi(<DnsChangeReview view={view} changes={[{ action: 'update', before, after }]} />)
  expect(mixed).toContain(i18n.t('domains.review.title'))
  expect(mixed).toContain(before.content)
  expect(mixed).toContain(after.content)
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

test('managed routing exposes both address choices only when the catch-all is available', () => {
  const { view, render } = setupFixture()
  view.native = ['routingMode', 'catchAllTarget'].map(key => ({
    key, provider: 'cloudflare', role: 'receive', state: 'action', fix: 'auto',
  }))
  view.services.receiving!.reason = 'cloudflareRoutingChoice'
  expect(render()).toContain(i18n.t('providerSetup.cloudflare.routingAddresses'))
  expect(render()).toContain(i18n.t('providerSetup.cloudflare.routingAll'))
  view.services.receiving!.reason = 'cloudflareCatchAllConflict'
  view.services.receiving!.requiresDashboard = true
  const conflict = render()
  expect(conflict).toContain('https://dash.cloudflare.com/')
  expect(conflict).toContain(i18n.t('providerSetup.cloudflare.catchAllTitle'))
  expect(conflict).not.toContain(i18n.t('providerSetup.cloudflare.routingAddresses'))
  expect(conflict).not.toContain(i18n.t('providerSetup.cloudflare.routingAll'))
  view.native[0]!.state = 'ok'
  view.native[0]!.fix = undefined
  view.services.receiving!.canUseAddresses = true
  expect(render()).toContain(i18n.t('providerSetup.cloudflare.routingAddresses'))
  expect(render()).not.toContain(i18n.t('providerSetup.cloudflare.routingAll'))
})

test('specific routing and sending reasons show actionable guidance and preview codes', () => {
  const { render, view } = setupFixture()
  view.services.receiving!.reason = 'vendorError'
  expect(render()).toContain(renderToStaticMarkup(i18n.t('onboarding.connect.stepFailed')))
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

test('Cloudflare apex with two address rules can continue before the first inbox and exposes blocked records', () => {
  const { view, render } = setupFixture()
  const name = 'daokuan.dev'
  view.domain.name = name
  view.domain.sendProviderId = 'cloudflare'
  view.services.receiving!.status = 'ready'
  view.services.sending = { id: 'cloudflare', name: 'Cloudflare', role: 'send', driver: 'cloudflare', status: 'ready' }
  const dashboardUrl = 'https://dash.cloudflare.com/'
  view.native = [
    { role: 'receive', provider: 'cloudflare', key: 'addressRules', state: 'ok', value: 2, dashboardUrl },
    { role: 'receive', provider: 'cloudflare', key: 'routingMode', state: 'ok', value: 'addresses', dashboardUrl },
    { role: 'receive', provider: 'cloudflare', key: 'catchAllTarget', state: 'notNeeded', value: 'conflict', dashboardUrl },
  ]
  const base = view.records[0]!
  view.records = (['receiving', 'sending'] as const).flatMap(group => {
    const host = group === 'receiving' ? name : 'cf-bounce.' + name
    return [
      ...[1, 2, 3].map(n => ({ ...base, group, id: group + n, name: host, value: `route${n}.mx.cloudflare.net` })),
      { ...base, group, id: group + 'spf', type: 'TXT' as const, name: host, value: 'v=spf1 include:_spf.mx.cloudflare.net ~all' },
      { ...base, group, id: group + 'dkim', type: 'TXT' as const, name: group + '._domainkey.' + name, value: 'p=test' },
    ]
  })
  const button = new RegExp(`<button[^>]*>${i18n.t('common.continue')}</button>`)
  view.ready = true
  const ready = render()
  expect(ready).toContain(i18n.t('domains.native.conflict'))
  expect(ready).toContain(i18n.t('domains.native.notNeeded'))
  expect(ready).not.toContain(i18n.t('providerSetup.cloudflare.catchAllTitle'))
  expect(ready).toContain(i18n.t('domains.records.readyTitle', { domain: name }))
  expect(ready.match(button)?.[0]).toBeDefined()
  expect(ready.match(button)?.[0]).not.toContain(' disabled=""')
  view.ready = false
  for (const row of view.records.filter(row => row.id.endsWith('dkim'))) row.state = 'missing'
  const blocked = render()
  expect(blocked.match(button)?.[0]).toContain(' disabled=""')
  expect(blocked).toContain(i18n.t('domains.records.progress', { done: 8, total: 10 }))
  expect(blocked).toContain('receiving._domainkey.daokuan.dev')
  expect(blocked).toContain('sending._domainkey.daokuan.dev')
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
  expect(waiting).toContain('route1.mx.cloudflare.net')
  expect(waiting).not.toContain(i18n.t('domains.automatic.button'))
  view.services.receiving!.reason = 'cloudflareRoutingOff'
  view.automation = null
  view.cloudflareRecords = [{ type: 'MX', name: view.domain.name, content: 'route1.mx.cloudflare.net', priority: 10 }]
  const automatic = render()
  expect(automatic).toContain('route1.mx.cloudflare.net')
  expect(automatic).not.toContain(i18n.t('domains.review.confirm'))
  view.cloudflareRecords = []
  expect(automatic).toContain(i18n.t('domains.review.cloudflareSetup'))
  expect(automatic).not.toContain('https://dash.cloudflare.com/')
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
  view.services.receiving!.reason = 'cloudflareRoutingOff'
  view.services.receiving!.requiresDashboard = true
  expect(render()).toContain('https://dash.cloudflare.com/')
  expect(render()).not.toContain(i18n.t('domains.review.cloudflareSetup'))
  view.services.sending = { ...view.services.receiving!, role: 'send', reason: 'cloudflareManagesSending' }
  view.services.receiving = null
  expect(render()).toContain('https://dash.cloudflare.com/')
  expect(render()).not.toContain(i18n.t('domains.review.cloudflareSetup'))
})
