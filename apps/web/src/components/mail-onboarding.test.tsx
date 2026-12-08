import { expect, test } from 'bun:test'
import type { MailDomainDetection } from '@openagentinbox/core'
import { createI18n } from '@openagentinbox/i18n'
import { renderToStaticMarkup } from 'react-dom/server'
import { I18nextProvider } from 'react-i18next'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ConnectAccountFeedback, MailPlanStep } from './mail-onboarding'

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
    recommendation: { receiving: 'resend', sending: 'resend' },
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
          services={detection.recommendation}
          onServiceChange={() => {}}
          reusable={{ receiving: undefined, sending: undefined }}
        />
      </TooltipProvider>
    </I18nextProvider>,
  )

  const markup = render(true)
  expect(markup).toContain('role="radio"')
  expect(markup).toContain(i18n.t('onboarding.plan.useAddress', { domain: 'agents.example.com' }))
  expect(markup).toContain(i18n.t('onboarding.plan.movesMail'))
  expect(markup).toContain(i18n.t('providerSetup.recommended'))
  expect(markup.match(/<button[^>]* disabled=""[^>]*>/g)).toHaveLength(2)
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
