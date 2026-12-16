import type { DomainSetupView } from '@openagentinbox/core'
import { useTranslation } from 'react-i18next'

export function PlusAddressingHint({ domain, name, native, id }: {
  domain: string
  name?: string
  native: DomainSetupView['native']
  id?: string
}) {
  const { t } = useTranslation()
  const pending = native.some(row => row.role === 'receive' && row.provider === 'cloudflare'
    && row.key === 'subaddressing' && row.state === 'action')
  return (
    <p id={id} className="text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
      {name ? t('inboxes.plusHint', { name, domain }) : t('domains.services.plusHint', { domain })}
      {pending && <span className="mt-1 block font-medium text-foreground">{t('domains.services.plusPending')}</span>}
    </p>
  )
}
