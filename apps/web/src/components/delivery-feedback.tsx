import { AlertTriangle } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { TechnicalDetails } from '@/components/technical-details'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'

// Cloudflare can return only a code. Keep the documented message key available for diagnosis.
const cloudflareErrors = {
  'cloudflare:10001': ['domains.service.rejected', 'invalid_request_schema'],
  'cloudflare:10004': ['settings.decisionErrors.rate_limited', 'throttled'],
  'cloudflare:10102': ['domains.service.cloudflareSendingPermission', 'authentication.forbidden'],
  'cloudflare:10105': ['onboarding.connect.sendingUnavailable', 'authentication.not_entitled'],
  'cloudflare:10204': ['domains.service.cloudflareManagesSending', 'email.sender_not_configured'],
  'cloudflare:10205': ['domains.service.rejected', 'email.recipient_suppressed'],
  'cloudflare:10206': ['domains.service.pending', 'email.sending_not_ready'],
  'cloudflare:10208': ['domains.service.verifiedOnly', 'email.recipient_plan_restricted'],
} as const

export function DeliveryFeedback({ status, responseCode, responseDetail, deliveryIssue }: {
  status?: string
  responseCode?: unknown
  responseDetail?: unknown
  deliveryIssue?: { state: 'retrying' }
}) {
  const { t } = useTranslation()
  if (deliveryIssue?.state === 'retrying' && (status === 'queued' || status === 'sending')) {
    return <p role="status" className="px-3 py-2 text-xs text-muted-foreground">{t('domains.service.retrying')}</p>
  }
  if (status === 'unknown' && typeof responseCode === 'string' && typeof responseDetail === 'string') {
    return <TechnicalDetails codes={[`${responseCode}: ${responseDetail}`]} />
  }
  if (status !== 'failed' || typeof responseCode !== 'string') return null
  const cloudflare = responseCode.startsWith('cloudflare:')
  const known = cloudflare ? cloudflareErrors[responseCode as keyof typeof cloudflareErrors] : undefined
  const detail = typeof responseDetail === 'string' && responseDetail
    ? responseDetail : known && `email.sending.error.${known[1]}`
  if (!cloudflare && !detail) return null
  return (
    <Alert variant="warning">
      <AlertTriangle />
      <AlertDescription>
        <p>{cloudflare ? t(known?.[0] ?? 'domains.service.rejected', { provider: 'Cloudflare' }) : t('inbox.status.failed')}</p>
        <TechnicalDetails codes={[detail ? `${responseCode}: ${detail}` : responseCode]} />
      </AlertDescription>
    </Alert>
  )
}

export function SubaddressChip({ tag }: { tag: string | null }) {
  if (!tag) return null
  return <Badge variant="secondary" className="ms-1.5 max-w-full whitespace-normal break-all px-1.5 font-mono text-muted-foreground">+{tag}</Badge>
}
