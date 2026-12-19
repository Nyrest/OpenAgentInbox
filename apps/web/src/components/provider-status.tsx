import type { ServiceLink } from '@openagentinbox/core'
import { useTranslation } from 'react-i18next'
import { StatusPulse } from '@/components/brand-icons'
import { TechnicalDetails } from '@/components/technical-details'
import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'
import type { listProviderConnections } from '@/server/providers.functions'

type ProviderRow = Awaited<ReturnType<typeof listProviderConnections>>[number]
type WorkerIssue = NonNullable<ServiceLink['workerIssue']>

const workerIssueKeys = {
  worker_customized: 'domains.native.workerIssues.customized',
  worker_download_failed: 'domains.native.workerIssues.downloadFailed',
  worker_upload_failed: 'domains.native.workerIssues.uploadFailed',
} as const satisfies Record<WorkerIssue, string>

export function WorkerIssueDetails({ code }: { code: WorkerIssue }) {
  const { t } = useTranslation()
  const key = Object.hasOwn(workerIssueKeys, code) ? workerIssueKeys[code] : undefined
  return (
    <div className="min-w-0 basis-full space-y-1.5">
      {key && <p className="text-xs leading-relaxed text-muted-foreground">{t(key)}</p>}
      <div onClick={event => event.stopPropagation()}>
        <TechnicalDetails codes={[code]} />
      </div>
    </div>
  )
}

export function ProviderStatus({ provider }: { provider: Pick<ProviderRow, 'health' | 'enabled' | 'workerIssue'> }) {
  const { t } = useTranslation()
  return (
    <div className={cn('flex flex-wrap items-center gap-1.5', provider.workerIssue && 'min-w-0 basis-full')}>
      <StatusPulse
        tone={provider.health === 'healthy' ? 'healthy' : provider.health === 'unhealthy' ? 'error' : 'neutral'}
        label={t(`common.${provider.health}`)}
      />
      {!provider.enabled && <Badge variant="secondary">{t('common.disabled')}</Badge>}
      {provider.workerIssue && <>
        <Badge variant="secondary">{t('domains.native.worker')}</Badge>
        <span className="text-xs">{t('domains.native.action')}</span>
        <WorkerIssueDetails code={provider.workerIssue} />
      </>}
    </div>
  )
}
