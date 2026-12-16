import { AlertTriangle } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { TechnicalDetails } from '@/components/technical-details'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'

export function DeliveryFeedback({ status, responseCode, deliveryIssue }: {
  status?: string
  responseCode?: unknown
  deliveryIssue?: { state: 'retrying' }
}) {
  const { t } = useTranslation()
  if (deliveryIssue?.state === 'retrying' && (status === 'queued' || status === 'sending')) {
    return <p role="status" className="px-3 py-2 text-xs text-muted-foreground">{t('domains.service.retrying')}</p>
  }
  if (status !== 'failed' || typeof responseCode !== 'string' || !responseCode.startsWith('cloudflare:')) return null
  return (
    <Alert variant="warning">
      <AlertTriangle />
      <AlertDescription>
        <p>{t(responseCode === 'cloudflare:10208' ? 'domains.service.verifiedOnly' : 'domains.service.rejected')}</p>
        <TechnicalDetails codes={[responseCode]} />
      </AlertDescription>
    </Alert>
  )
}

export function SubaddressChip({ tag }: { tag: string | null }) {
  if (!tag) return null
  return <Badge variant="secondary" className="ms-1.5 max-w-full whitespace-normal break-all px-1.5 font-mono text-muted-foreground">+{tag}</Badge>
}
