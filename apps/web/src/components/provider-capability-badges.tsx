import type { ProviderCapabilities } from '@openagentinbox/shared'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'

export function ProviderCapabilityBadges({ capabilities }: { capabilities: ProviderCapabilities }) {
  const { t } = useTranslation()
  const { receive, send, deliveryEvents } = capabilities
  if (!receive && !send && !deliveryEvents) return null

  return (
    <div className="flex flex-wrap gap-1.5">
      {receive && <Badge variant="info">{t('providers.cap.receiving')}</Badge>}
      {send && <Badge variant="secondary">{t('providers.cap.sending')}</Badge>}
      {deliveryEvents && <Badge variant="success">{t('providers.cap.deliveryEvents')}</Badge>}
    </div>
  )
}
