import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { Mail } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { EmptyState } from '@/components/page-header'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { domainsOptions } from '@/lib/queries/mail'
import { hasMailService } from '@/lib/workspace-setup'
import { canManage } from '@/lib/queries/session'
import { useWorkspace } from '@/lib/workspace'

export function InboxEmptyState() {
  const { t } = useTranslation()
  const { organizationId, activeOrganization, openCreateWorkspace } = useWorkspace()
  const manager = canManage(activeOrganization)
  const domains = useQuery({ ...domainsOptions(organizationId), enabled: manager })
  if (!organizationId) return (
    <EmptyState icon={Mail} title={t('common.noWorkspace')}
      action={<Button size="sm" onClick={openCreateWorkspace}>{t('common.createWorkspace')}</Button>} />
  )
  if (!manager) return (
    <EmptyState icon={Mail} title={t('inboxes.emptyTitle')} description={t('inboxes.askManager')} />
  )
  if (domains.isLoading) return <Skeleton className="h-52 rounded-xl" />
  if (domains.isError && !domains.data) return (
    <EmptyState icon={Mail} title={t('common.unexpectedError')}
      action={<Button size="sm" onClick={() => void domains.refetch()}>{t('common.retry')}</Button>} />
  )
  const ready = domains.data?.some(hasMailService)
  return (
    <EmptyState
      icon={Mail}
      title={t('inboxes.emptyTitle')}
      description={t(ready ? 'inboxes.emptyHint' : 'inboxes.needsDomain')}
      action={
        <Button size="sm" asChild>
          {ready
            ? <Link to="/inboxes" search={{ create: true }}>{t('inboxes.createButton')}</Link>
            : <Link to="/domains" search={{ add: true }}>{t('providers.addDomain')}</Link>}
        </Button>
      }
    />
  )
}
