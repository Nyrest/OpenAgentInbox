import { expect, test } from 'bun:test'
import type { SetupRecord } from '@openagentinbox/core'
import { createI18n } from '@openagentinbox/i18n'
import { renderToStaticMarkup } from 'react-dom/server'
import { I18nextProvider } from 'react-i18next'
import { DnsRecordsTable } from './dns-records-table'
import { TooltipProvider } from './ui/tooltip'

test('groups DNS records in verification, sending, receiving order and shows their states', () => {
  const i18n = createI18n('en')
  const domain = 'example.com'
  const records: SetupRecord[] = [
    {
      id: 'mx', group: 'receiving', purpose: 'receiving', provider: 'ses', type: 'MX', name: domain,
      host: '@', value: 'incoming-smtp.us-east-1.amazonaws.com', priority: 10, state: 'replace',
      current: ['old-mx.example.net'], optional: false,
    },
    {
      id: 'dkim', group: 'sending', purpose: 'signing', provider: 'resend', type: 'TXT', name: `resend._domainkey.${domain}`,
      host: 'resend._domainkey', value: 'p=public-key', state: 'missing', current: [], optional: false,
    },
    {
      id: 'dmarc', group: 'sending', purpose: 'dmarc', provider: 'resend', type: 'TXT', name: `_dmarc.${domain}`,
      host: '_dmarc', value: 'v=DMARC1; p=none', state: 'update', current: ['v=DMARC1'], optional: true,
    },
    {
      id: 'ownership', group: 'verification', purpose: 'ownership', provider: null, type: 'TXT', name: `_openagentinbox.${domain}`,
      host: '_openagentinbox', value: 'ownership-proof', state: 'ok', current: ['ownership-proof'], optional: false,
    },
  ]
  const markup = renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <TooltipProvider>
        <DnsRecordsTable domain={domain} records={records} services={{
          receiving: { id: 'ses', driver: 'ses', name: 'SES receiving', role: 'receive', status: 'pending' },
          sending: { id: 'resend', driver: 'resend', name: 'Resend sending', role: 'send', status: 'pending' },
        }} />
      </TooltipProvider>
    </I18nextProvider>,
  )
  const table = markup.slice(markup.indexOf('<table'), markup.indexOf('</table>'))
  const verification = table.indexOf(i18n.t('dnsTable.group.verification'))
  const sending = table.indexOf(i18n.t('dnsTable.group.sending'))
  const receiving = table.indexOf(i18n.t('dnsTable.group.receiving'))
  expect(verification).toBeGreaterThanOrEqual(0)
  expect(sending).toBeGreaterThan(verification)
  expect(receiving).toBeGreaterThan(sending)
  expect(table).toContain(i18n.t('dnsTable.state.ok'))
  expect(table).toContain(i18n.t('dnsTable.state.missing'))
  expect(table.split(i18n.t('dnsTable.state.update'))).toHaveLength(3)
  expect(table).toContain(i18n.t('domains.records.recommended'))
  expect(table).toContain(i18n.t('dnsTable.priority', { n: 10 }))
  expect(table).toContain(i18n.t('dnsTable.current', { values: 'old-mx.example.net' }))
  expect(table).not.toContain(i18n.t('dnsTable.current', { values: 'ownership-proof' }))
  expect(table).toContain('SES receiving')
  expect(table).toContain('Resend sending')
})
