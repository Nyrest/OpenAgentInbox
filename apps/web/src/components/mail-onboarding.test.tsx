import { expect, test } from 'bun:test'
import type { MailDomainDetection } from '@openagentinbox/core'
import { createI18n } from '@openagentinbox/i18n'
import { renderToStaticMarkup } from 'react-dom/server'
import { I18nextProvider } from 'react-i18next'
import { TooltipProvider } from '@/components/ui/tooltip'
import { StepResults } from './provider-setup'
import { CloudflareChecklist, ConnectAccountFeedback, createReceiveChallenge, MailPlanStep, SetupModeChoice } from './mail-onboarding'

test('mail onboarding plan recommends a subdomain for existing mail and disables Cloudflare on other DNS hosts', () => {
  const i18n = createI18n('en')
  const detection: MailDomainDetection = {
    domain: 'example.com',
    dnsHost: { id: 'route53', name: 'Amazon Route 53', url: null },
    mailHost: { id: 'google', name: 'Google Workspace' },
    existingDomainId: null,
    hasExistingMail: true,
    suggestedSubdomain: 'agents.example.com',
    connections: [],
    recommendation: 'resend',
  }
  const render = (hasExistingMail: boolean) => renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <TooltipProvider>
        <MailPlanStep
          detection={{ ...detection, hasExistingMail }}
          useSubdomain={hasExistingMail}
          onAddressChange={() => {}}
          prefix="agents"
          onPrefixChange={() => {}}
          service={detection.recommendation}
          onServiceChange={() => {}}
          onAccountChange={() => {}}
        />
      </TooltipProvider>
    </I18nextProvider>,
  )

  const markup = render(true)
  expect(markup.match(/aria-pressed="true"/g)).toHaveLength(1)
  expect(markup).not.toContain(i18n.t('onboarding.plan.receiving'))
  expect(markup).not.toContain(i18n.t('onboarding.plan.sending'))
  expect(markup).toContain('role="radio"')
  expect(markup).toContain(i18n.t('onboarding.plan.useAddress', { domain: 'agents.example.com' }))
  expect(markup).toContain(i18n.t('onboarding.plan.movesMail'))
  expect(markup).toContain(i18n.t('providerSetup.recommended'))
  expect(markup.match(/<button[^>]* disabled=""[^>]*>/g)).toHaveLength(1)
  expect(markup).toContain(i18n.t('onboarding.plan.cloudflareDns').replace("'", '&#x27;'))
  expect(render(false)).not.toContain('role="radio"')
})

test('ConnectAccountCard feedback renders the missing Cloudflare permissions by name', () => {
  const i18n = createI18n('en')
  const markup = renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <ConnectAccountFeedback result={{ ok: false, problem: 'missingPermissions', missingPermissions: ['dns', 'workersScripts'] }} />
    </I18nextProvider>,
  )

  expect(markup).toContain(i18n.t('onboarding.connect.missingPermissions'))
  expect(markup).toContain(i18n.t('onboarding.connect.permissions.dns'))
  expect(markup).toContain(i18n.t('onboarding.connect.permissions.workersScripts'))
  expect(markup).toContain(i18n.t('onboarding.connect.editToken'))
  expect(markup).not.toContain(i18n.t('onboarding.connect.permissions.zoneSettings'))
})

test('provider steps reserve completion labels for successful steps', () => {
  const i18n = createI18n('en')
  const ids = ['events', 'worker', 'storage', 'subscription'] as const
  const render = (status: 'done' | 'failed' | 'pending') => renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <StepResults steps={ids.map(id => ({ id, status }))} />
    </I18nextProvider>,
  )
  const done = render('done')
  for (const markup of [render('pending'), render('failed')]) {
    for (const id of ids) {
      const label = i18n.t(`providerSetup.results.steps.${id}`)
      expect(done).toContain(label)
      expect(markup).not.toContain(label)
    }
    expect(markup).toContain('Delivery tracking')
    expect(markup).toContain('Email Worker')
    expect(markup).toContain('Private storage for incoming mail')
    expect(markup).toContain('Notification subscription')
  }
})

test('failed setup steps explain invalid webhook details and always show a reason', () => {
  const i18n = createI18n('en')
  const markup = renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <StepResults steps={[
        { id: 'events', status: 'failed', problem: 'invalidResponse' },
        { id: 'events', status: 'failed', problem: 'rateLimited' },
        { id: 'events', status: 'failed', problem: 'permission' },
        { id: 'events', status: 'failed', problem: 'endpoint', message: 'Invalid endpoint' },
        { id: 'worker', status: 'failed', message: 'Worker upload denied' },
        { id: 'storage', status: 'failed', message: '  ' },
      ]} />
    </I18nextProvider>,
  ).replaceAll('&#x27;', "'")
  expect(markup).toContain(i18n.t('onboarding.connect.invalidWebhook'))
  expect(markup).toContain(i18n.t('settings.decisionErrors.rate_limited'))
  expect(markup).toContain(i18n.t('onboarding.connect.resendInstructions'))
  expect(markup).toContain(i18n.t('onboarding.connect.endpointRejected'))
  expect(markup).toContain('Invalid endpoint')
  expect(markup).toContain('Worker upload denied')
  expect(markup).toContain(i18n.t('onboarding.connect.vendorError'))
})

test('Cloudflare has no manual setup choice', () => {
  expect(renderToStaticMarkup(
    <I18nextProvider i18n={createI18n('en')}>
      <SetupModeChoice cloudflare manual onChange={() => {}} />
    </I18nextProvider>,
  )).toBe('')
})

test('offers both setup modes and explains the selected mode', () => {
  const i18n = createI18n('en')
  for (const manual of [false, true]) {
    const markup = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <SetupModeChoice cloudflare={false} manual={manual} onChange={() => {}} />
      </I18nextProvider>,
    )
    expect(markup).toContain(i18n.t('providers.enterSettingsManually'))
    expect(markup).toContain(i18n.t('providerSetup.automatic'))
    expect(markup).toContain(i18n.t(manual ? 'onboarding.connect.manualHint' : 'onboarding.connect.automaticHint'))
    expect(markup.match(/aria-pressed="true"/g)).toHaveLength(1)
  }
})

test('generates a fresh exact subject for the inbound delivery check', () => {
  const { token, subject } = createReceiveChallenge()
  expect(token).toMatch(/^[A-Z2-7]{10}$/)
  expect(subject).toBe('OpenAgentInbox delivery test ' + token)
  expect(createReceiveChallenge().token).not.toBe(token)
})

test('Cloudflare checklist distinguishes missing access, unavailable sending and invalid tokens', () => {
  const i18n = createI18n('en')
  const render = (status: 'invalid' | 'incomplete') => renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <CloudflareChecklist result={{ status, checks: [
        { key: 'dns', state: 'missing' }, { key: 'sending', state: 'unavailable' },
      ] }} retry={() => {}} />
    </I18nextProvider>,
  )
  const markup = render('incomplete')
  expect(markup).toContain('DNS records')
  expect(markup).not.toContain('Can read DNS records')
  expect(markup).not.toContain('Can use Email Sending')
  const pending = renderToStaticMarkup(
    <I18nextProvider i18n={i18n}><CloudflareChecklist retry={() => {}} /></I18nextProvider>,
  )
  expect(pending).toContain('API token')
  expect(pending).not.toContain('Token is active')
  expect(pending).not.toContain('Can ')
  expect(markup).toContain('Add Zone · DNS: Read to this token')
  expect(markup).toContain('available on this Cloudflare account yet')
  expect(markup).toContain('https://dash.cloudflare.com/profile/api-tokens')
  expect(markup).toContain('Check again')
  expect(render('invalid')).not.toContain('Can read DNS records')
  expect(render('invalid')).toContain('Create a new one with the link above')
})
