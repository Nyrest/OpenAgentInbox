import { useQuery, useQueryClient } from '@tanstack/react-query'
import { PagePending } from '@/components/page-pending'
import { domainSummariesOptions } from '@/lib/queries/mail'
import { canManage, managerWorkspace } from '@/lib/queries/session'
import { z } from 'zod'
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { ChevronRight, Globe, Plus, Trash2 } from 'lucide-react'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ProviderMark, StatusPulse, TintedIcon } from '@/components/brand-icons'
import { DomainSetupDialog } from '@/components/domain-setup'
import { MailOnboardingFlow } from '@/components/mail-onboarding'
import { EmptyState, PageHeader } from '@/components/page-header'
import { ActionButton } from '@/components/action-button'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { useToast } from '@/components/ui/toast'
import { useWorkspace } from '@/lib/workspace'
import { deleteDomain, listDomainSummaries } from '@/server/domains.functions'

export const Route = createFileRoute('/_app/domains')({
  validateSearch: z.object({ add: z.boolean().optional() }),
  loader: async ({ context: { queryClient } }) => {
    const org = await managerWorkspace(queryClient)
    await queryClient.ensureQueryData(domainSummariesOptions(org.id))
  },
  pendingComponent: PagePending,
  component: DomainsPage,
})

type DomainSummary = Awaited<ReturnType<typeof listDomainSummaries>>[number]

function domainState(domain: DomainSummary) {
  if (!domain.receiveProviderId && !domain.sendProviderId) return 'notSetUp' as const
  if (domain.setupReady) return 'ready' as const
  if (domain.status === 'verified' && domain.records.verified === domain.records.total) return 'notSetUp' as const
  return 'needsDns' as const
}

function DomainsPage() {
  const { t } = useTranslation()
  const { notify } = useToast()
  const { organizationId, activeOrganization } = useWorkspace()
  const { add } = Route.useSearch()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const addTrigger = useRef<HTMLButtonElement>(null)
  const [dialog, setDialog] = useState<{ open: boolean; domainId: string | null }>({ open: false, domainId: null })

  const summaries = useQuery({ ...domainSummariesOptions(organizationId), enabled: canManage(activeOrganization) })
  if (!canManage(activeOrganization)) return null
  const domains = summaries.data ?? []

  function refresh() {
    void queryClient.invalidateQueries({ queryKey: domainSummariesOptions(organizationId).queryKey })
    void queryClient.invalidateQueries({ queryKey: ['domains', organizationId] })
    void queryClient.invalidateQueries({ queryKey: ['providers', organizationId] })
  }

  function closeAdd() {
    if (add) void navigate({ to: '/domains', resetScroll: false, search: {}, replace: true })
    setDialog({ open: false, domainId: null })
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
    <Button size="sm" disabled={!organizationId} onClick={event => {
      addTrigger.current = event.currentTarget
      setDialog({ open: true, domainId: null })
    }}>
      <Plus className="size-3.5" />
      <span>{t('domains.addDomain')}</span>
    </Button>
  )

  return (
    <div className="workspace-page" data-route="domains">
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
              onRemove={() => remove(domain)}
            />
          ))}
        </div>
      )}

      {organizationId && (
        dialog.domainId && !add ? (
          <DomainSetupDialog
            key={`${organizationId}-${dialog.domainId}`}
            open={dialog.open}
            domainId={dialog.domainId}
            domainName={domains.find(domain => domain.id === dialog.domainId)?.name}
            onOpenChange={(open) => setDialog((current) => ({ ...current, open }))}
            onChanged={refresh}
          />
        ) : (
          <Dialog open={dialog.open || Boolean(add)} onOpenChange={(open) => { if (!open) closeAdd() }}>
            <DialogContent padded={false} className="max-w-3xl" onCloseAutoFocus={event => {
              const trigger = addTrigger.current
              addTrigger.current = null
              if (trigger?.isConnected) {
                event.preventDefault()
                trigger.focus({ preventScroll: true })
              }
            }}>
              <DialogHeader className="border-b border-border/70 px-6 py-4">
                <DialogTitle>{t('domains.addDomain')}</DialogTitle>
                <DialogDescription>{t('domains.subtitle')}</DialogDescription>
              </DialogHeader>
              {(dialog.open || add) && (
                <MailOnboardingFlow
                  key={organizationId}
                  organizationId={organizationId}
                  variant="dialog"
                  onChanged={refresh}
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

function DomainCard({ domain, onOpen, onRemove }: { domain: DomainSummary; onOpen: () => void; onRemove: () => Promise<void> }) {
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
            {(['receiving', 'sending'] as const).map(role => {
              const service = domain[role]
              return (
                <span key={role} className="inline-flex min-w-0 flex-wrap items-center gap-1.5">
                  {t(`domains.service.${role}`)}
                  {service && <ProviderMark driver={service.driver} className="size-3 shrink-0" />}
                  <span className="break-all font-medium text-foreground">{service?.name ?? t('domains.services.none')}</span>
                </span>
              )
            })}
            {state === 'needsDns' && domain.records.total > 0 && (
              <span>{t('domains.recordsProgress', { verified: domain.records.verified, total: domain.records.total })}</span>
            )}
          </div>
        </div>
      </button>
      <div className="flex flex-wrap items-center justify-end gap-1">
        {domain.status === 'verified' && (domain.receiveProviderId || domain.sendProviderId) && (
          <Button size="sm" asChild>
            <Link to="/inboxes" search={{ create: true, domainId: domain.id }}>
              {t('inboxes.createButton')}
            </Link>
          </Button>
        )}
        <Button variant={state === 'ready' ? 'outline' : 'default'} size="sm" className="h-8 gap-1" onClick={onOpen}>
          <span>{state === 'ready' ? t('domains.manage') : t('domains.continueSetup')}</span>
          <ChevronRight className="size-3.5" />
        </Button>
        <ActionButton
          variant="ghost"
          size="icon-sm"
          className="hover:bg-destructive-soft"
          title={t('domains.deleteDomain')}
          aria-label={t('domains.deleteDomain')}
          onClick={onRemove}
        >
          <Trash2 className="size-3.5 text-destructive" />
        </ActionButton>
      </div>
    </Card>
  )
}
