import { useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import { ArrowDownToLine, ArrowUpFromLine, ChevronRight, Globe, Plus, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ProviderMark, StatusPulse, TintedIcon } from '@/components/brand-icons'
import { DomainSetupDialog } from '@/components/domain-setup'
import { MailOnboardingFlow } from '@/components/mail-onboarding'
import { EmptyState, PageHeader } from '@/components/page-header'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { useToast } from '@/components/ui/toast'
import { useWorkspace } from '@/lib/workspace'
import { deleteDomain, listDomainSummaries } from '@/server/domains.functions'

export const Route = createFileRoute('/_app/domains')({
  component: DomainsPage,
})

type DomainSummary = Awaited<ReturnType<typeof listDomainSummaries>>[number]

function domainState(domain: DomainSummary) {
  if (!domain.receiving && !domain.sending) return 'notSetUp' as const
  if (domain.status === 'verified' && domain.records.total > 0 && domain.records.verified >= domain.records.total) return 'ready' as const
  return 'needsDns' as const
}

function DomainsPage() {
  const { t } = useTranslation()
  const { notify } = useToast()
  const { organizationId } = useWorkspace()
  const queryClient = useQueryClient()
  const [dialog, setDialog] = useState<{ open: boolean; domainId: string | null }>({ open: false, domainId: null })

  const summaries = useQuery({
    queryKey: ['domain-summaries', organizationId],
    enabled: Boolean(organizationId),
    queryFn: () => listDomainSummaries({ data: { organizationId: organizationId! } }),
  })
  const domains = summaries.data ?? []

  function refresh() {
    void queryClient.invalidateQueries({ queryKey: ['domain-summaries', organizationId] })
    void queryClient.invalidateQueries({ queryKey: ['domains', organizationId] })
    void queryClient.invalidateQueries({ queryKey: ['providers', organizationId] })
  }

  function closeAdd() {
    setDialog({ open: false, domainId: null })
    refresh()
  }

  async function remove(domain: DomainSummary) {
    if (!organizationId || !window.confirm(t('domains.deleteConfirm', { name: domain.name }))) return
    try {
      await deleteDomain({ data: { organizationId, domainId: domain.id } })
      refresh()
    } catch (error) {
      notify(error instanceof Error ? error.message : t('common.unexpectedError'), 'error')
    }
  }

  const addButton = (
    <Button size="sm" onClick={() => setDialog({ open: true, domainId: null })} disabled={!organizationId}>
      <Plus className="size-3.5" />
      <span>{t('domains.addDomain')}</span>
    </Button>
  )

  return (
    <div className="workspace-page animate-page-in" data-route="domains">
      <PageHeader icon={Globe} title={t('domains.title')} description={t('domains.subtitle')} actions={addButton} />

      {summaries.isLoading ? (
        <Skeleton className="h-40 w-full rounded-xl" />
      ) : domains.length === 0 ? (
        <EmptyState icon={Globe} title={t('domains.emptyTitle')} description={t('domains.emptyHint')} action={addButton} />
      ) : (
        <div className="grid gap-3">
          {domains.map((domain) => (
            <DomainCard
              key={domain.id}
              domain={domain}
              onOpen={() => setDialog({ open: true, domainId: domain.id })}
              onRemove={() => void remove(domain)}
            />
          ))}
        </div>
      )}

      {organizationId && (
        dialog.domainId ? (
          <DomainSetupDialog
            key={`${organizationId}-${dialog.domainId}`}
            open={dialog.open}
            domainId={dialog.domainId}
            onOpenChange={(open) => setDialog((current) => ({ ...current, open }))}
            onChanged={refresh}
          />
        ) : (
          <Dialog open={dialog.open} onOpenChange={(open) => { if (!open) closeAdd() }}>
            <DialogContent padded={false} className="max-w-3xl">
              <DialogHeader className="border-b border-border/70 px-6 py-4">
                <DialogTitle>{t('domains.addDomain')}</DialogTitle>
                <DialogDescription>{t('domains.subtitle')}</DialogDescription>
              </DialogHeader>
              {dialog.open && (
                <MailOnboardingFlow
                  key={organizationId}
                  organizationId={organizationId}
                  variant="dialog"
                  onFinished={closeAdd}
                  onCancel={closeAdd}
                />
              )}
            </DialogContent>
          </Dialog>
        )
      )}
    </div>
  )
}

function DomainCard({ domain, onOpen, onRemove }: { domain: DomainSummary; onOpen: () => void; onRemove: () => void }) {
  const { t } = useTranslation()
  const state = domainState(domain)
  return (
    <Card className="group flex flex-col gap-3 p-4 sm:flex-row sm:items-center">
      <button type="button" onClick={onOpen} className="flex min-w-0 flex-1 items-start gap-3 text-left cursor-pointer">
        <TintedIcon icon={Globe} tone={state === 'ready' ? 'success' : 'neutral'} size="sm" />
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="truncate font-mono text-sm font-medium">{domain.name}</span>
            <StatusPulse
              tone={state === 'ready' ? 'healthy' : state === 'needsDns' ? 'warning' : 'neutral'}
              label={t(`domains.status.${state}`)}
            />
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <ArrowDownToLine className="size-3 shrink-0" aria-hidden="true" />
              {t('domains.service.receiving')}
              {domain.receiving && <ProviderMark driver={domain.receiving.driver} className="size-3 shrink-0" />}
              <span className="break-all font-medium">{domain.receiving?.name ?? t('domains.services.none')}</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <ArrowUpFromLine className="size-3 shrink-0" aria-hidden="true" />
              {t('domains.service.sending')}
              {domain.sending && <ProviderMark driver={domain.sending.driver} className="size-3 shrink-0" />}
              <span className="break-all font-medium">{domain.sending?.name ?? t('domains.services.none')}</span>
            </span>
            {state === 'needsDns' && domain.records.total > 0 && (
              <span>{t('domains.recordsProgress', { verified: domain.records.verified, total: domain.records.total })}</span>
            )}
          </div>
        </div>
      </button>
      <div className="flex items-center justify-end gap-1">
        <Button variant={state === 'ready' ? 'outline' : 'default'} size="sm" className="h-8 gap-1" onClick={onOpen}>
          <span>{state === 'ready' ? t('domains.manage') : t('domains.continueSetup')}</span>
          <ChevronRight className="size-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          className="hover:bg-destructive-soft"
          title={t('domains.deleteDomain')}
          aria-label={t('domains.deleteDomain')}
          onClick={onRemove}
        >
          <Trash2 className="size-3.5 text-destructive" />
        </Button>
      </div>
    </Card>
  )
}
