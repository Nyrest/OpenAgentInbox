import type { DomainSetupView, ServiceLink } from '@openagentinbox/core'
import { useMutation, useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import {
  AlertTriangle, CheckCircle2, ChevronDown, CircleDashed, ExternalLink, Inbox, Send, XCircle,
} from 'lucide-react'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ProviderBrandIcon } from '@/components/brand-icons'
import { Field } from '@/components/dns-records-table'
import { DomainAccountPicker } from '@/components/domain-account-picker'
import { PlusAddressingHint } from '@/components/plus-addressing-hint'
import { WorkerIssueDetails } from '@/components/provider-status'
import { TechnicalDetails } from '@/components/technical-details'
import { errorText } from '@/components/provider-setup'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'
import { getDomainAddressUsage, updateDomain } from '@/server/domains.functions'

type Setting = DomainSetupView['native'][number]
type Role = ServiceLink['role']
type LaneProps = {
  view: DomainSetupView
  onView: (view: DomainSetupView) => void
  onPlusChanged: (enabled: boolean) => void
  onEditing: (editing: boolean) => void
  onSuggestSubdomain?: () => void
  onAuto: (key: string) => void
  onRoute: (choice: 'addresses' | 'all') => void
  busy: boolean
}

const settingKeys = [
  'routingEnabled', 'routingMode', 'catchAllTarget', 'addressRules', 'subaddressing', 'webhookEndpoint',
  'sendingDomain', 'dropSuppressedRecipients', 'previewEnabled', 'dmarc', 'recipientMode',
] as const

function DashboardLink({ url }: { url: string }) {
  const { t } = useTranslation()
  return (
    <Button asChild size="sm" variant="link" className="h-auto p-0 text-xs">
      <a href={url} target="_blank" rel="noreferrer">
        {t('domains.service.openCloudflare')}<ExternalLink className="size-3" />
      </a>
    </Button>
  )
}

function NativeRow({ row, onAuto, onPick, busy, actionLabel }: {
  actionLabel?: string
  row: Setting
  onAuto?: () => void
  onPick: () => void
  busy: boolean
}) {
  const { t } = useTranslation()
  const label = t(`domains.native.${settingKeys.find(key => key === row.key) ?? 'other'}`)
  const verifiedOnly = row.key === 'recipientMode' && row.value === 'verified_only'
  const { value } = row
  const detail = row.state === 'notNeeded' && value !== 'conflict' ? null
    : typeof value === 'number' ? t('domains.native.ruleUsage', { count: value })
    : typeof value === 'boolean' && row.key !== 'dmarc' ? t(value ? 'common.enabled' : 'common.disabled')
    : value === 'addresses' || value === 'catchAll' || value === 'worker' || value === 'conflict' || value === 'arbitrary'
      ? t(`domains.native.${value}`)
    : value === 'off' ? t('common.disabled')
    : verifiedOnly ? t('domains.native.verifiedOnly') : null

  return (
    <li className={cn('py-2 text-xs', row.state === 'notNeeded' && 'text-muted-foreground')}>
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <div className="min-w-0">
          <div>{label}</div>
          {detail && <div className="text-2xs text-muted-foreground">{detail}</div>}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Badge variant={row.state === 'ok' ? 'success' : row.state === 'action' ? 'warning' : 'outline'}>
            {t(`domains.native.${row.state}`)}
          </Badge>
          {row.fix === 'auto' && onAuto && (
            <Button size="sm" className="h-auto min-h-6 whitespace-normal px-2" variant="outline" disabled={busy} onClick={onAuto}>
              {actionLabel ?? t('domains.native.fix')}<span className="sr-only">{label}</span>
            </Button>
          )}
        </div>
      </div>
      {row.key === 'webhookEndpoint' && row.issue && row.host && (
        <div className="mt-2 space-y-2 rounded-lg border border-warning-border bg-warning-soft p-3 text-warning-soft-foreground [overflow-wrap:anywhere]">
          <p className="leading-relaxed">{t(`domains.native.webhookIssues.${row.issue}`, { host: row.host })}</p>
          {row.issue === 'challenged' && (
            <>
              <Field label={t('domains.native.webhookIssues.copyRule')} value={'starts_with(http.request.uri.path, "/webhooks/providers/")'} />
              <a className="inline-flex items-center gap-1 underline underline-offset-4" target="_blank" rel="noreferrer"
                href="https://developers.cloudflare.com/waf/custom-rules/skip/">
                {t('domains.native.webhookIssues.docs')}<ExternalLink className="size-3" />
              </a>
            </>
          )}
        </div>
      )}
      {verifiedOnly ? (
        <div className="mt-2 space-y-2 rounded-lg border border-warning-border bg-warning-soft p-3 text-warning-soft-foreground">
          <p className="leading-relaxed">{t('domains.service.verifiedOnly')}</p>
          <div className="flex flex-wrap gap-x-3 gap-y-2">
            {row.dashboardUrl && <DashboardLink url={row.dashboardUrl} />}
            <Button variant="link" size="sm" className="h-auto whitespace-normal p-0 text-left" disabled={busy} onClick={onPick}>
              {t('domains.service.sendElsewhere')}
            </Button>
          </div>
        </div>
      ) : row.fix === 'dashboard' && row.dashboardUrl && (
        <div className="mt-1"><DashboardLink url={row.dashboardUrl} /></div>
      )}
    </li>
  )
}

function ServiceGuidance({ service, view, onSuggestSubdomain, onRoute, busy, managed, dashboard }: {
  service: ServiceLink
  managed: boolean
  dashboard?: string
} & Pick<LaneProps, 'view' | 'onSuggestSubdomain' | 'onRoute' | 'busy'>) {
  const { t } = useTranslation()
  const { manual, domain: { name: domain } } = view
  const { reason } = service
  const provider = t(`providers.drivers.${service.driver}`)
  const routingChoice = reason === 'cloudflareRoutingChoice'
  const message = service.workerIssue ? t('domains.native.worker')
    : reason === 'vendorError'
    ? service.message ? t('domains.service.vendorError', { provider, message: service.message }) : t('onboarding.connect.stepFailed')
    : manual && (reason === 'resendNotAdded' || reason === 'sesNotAdded') ? t('onboarding.connect.manualHint')
    : reason === 'cloudflareCatchAllConflict' ? t('providerSetup.cloudflare.catchAllTitle')
    : reason === 'cloudflareRoutingChoice' ? t('providerSetup.cloudflare.routingTitle')
    : managed && reason === 'cloudflareManagesSending' ? t('domains.services.managedByCloudflare')
    : reason ? t(`domains.service.${reason}`, { domain })
    : service.status === 'pending' ? t('domains.service.pending', { provider }) : null
  const showLink = service.requiresDashboard || (!managed && (
    reason === 'cloudflareManagesSending' || reason === 'cloudflareSendingPermission' || reason === 'cloudflareRoutingOff'
  ))
  if (!message && !showLink && !service.previewErrors?.length) return null
  return (
    <div className="space-y-2 rounded-lg bg-muted/50 p-3 text-xs leading-relaxed [overflow-wrap:anywhere]">
      {message && <p>{message}</p>}
      {service.workerIssue && <WorkerIssueDetails code={service.workerIssue} />}
      {reason === 'cloudflareNonCloudflareMx' && onSuggestSubdomain && (
        <Button size="sm" variant="outline" disabled={busy} onClick={onSuggestSubdomain}>{t('domains.service.useSubdomain')}</Button>
      )}
      {!!service.previewErrors?.length && (
        <>
          {reason !== 'cloudflareSendingPreview' && <p>{t('domains.service.previewDetails')}</p>}
          <TechnicalDetails codes={service.previewErrors} />
        </>
      )}
      {(routingChoice || reason === 'cloudflareSubdomainLiteralOnly' || service.canUseAddresses) && (
        <>
          {routingChoice && <p>{t('providerSetup.cloudflare.reviewRule', { domain })}</p>}
          {!view.native.some(row => row.key === 'routingMode' && row.fix === 'auto') && (
            <div className="flex flex-wrap gap-2">
              <Button size="sm" className="h-auto min-h-8 whitespace-normal" variant="outline" disabled={busy} onClick={() => onRoute('addresses')}>
                {t('providerSetup.cloudflare.routingAddresses')}
              </Button>
              {routingChoice && <Button size="sm" className="h-auto min-h-8 whitespace-normal" disabled={busy} onClick={() => onRoute('all')}>
                {t('providerSetup.cloudflare.routingAll')}
              </Button>}
            </div>
          )}
        </>
      )}
      {showLink && <DashboardLink url={dashboard ?? 'https://dash.cloudflare.com/'} />}
    </div>
  )
}

export function DomainLanes({ view, busy, onEditing, onView, onPlusChanged, onRoute, onAuto, onSuggestSubdomain, managed }: LaneProps & { managed: boolean }) {
  const { t } = useTranslation()
  const plusId = useId()
  const { organizationId, id: domainId, name: domain } = view.domain
  const [picker, setPicker] = useState<Role>()
  const addresses = useQuery({
    queryKey: ['inboxes', organizationId, 'domain-usage', domainId],
    queryFn: () => getDomainAddressUsage({ data: { organizationId, domainId } }),
    refetchOnMount: 'always',
  })
  const usage = addresses.data
  const plus = useMutation({
    mutationFn: (subaddressing: boolean) =>
      updateDomain({ data: { organizationId, domainId, changes: { subaddressing } } }),
    onMutate: () => onEditing(true),
    onSuccess: result => onPlusChanged(result.subaddressing),
    onSettled: () => onEditing(false),
  })
  const plusEnabled = plus.isPending ? plus.variables : view.domain.subaddressing
  const showPlusHint = plusEnabled && !!view.services.receiving

  function choose(role?: Role) {
    onEditing(!!role)
    setPicker(role)
  }

  return (
    <div className="@container">
      <div className="grid items-stretch gap-3 @2xl:grid-cols-2">
        {(['receive', 'send'] as const).map(role => {
          const inbound = role === 'receive'
          const service = inbound ? view.services.receiving : view.services.sending
          const rows = view.native.filter(row => row.role === role)
          const routingChoice = service?.reason === 'cloudflareRoutingChoice'
          const Icon = inbound ? Inbox : Send
          const Status = service?.status === 'ready' ? CheckCircle2 : service?.status === 'error' ? XCircle
            : service?.status === 'action' ? AlertTriangle : CircleDashed
          const heading = t(inbound ? 'domains.service.receiving' : 'domains.service.sending')
          return (
            <section key={role} aria-label={heading} className="flex min-w-0 flex-col rounded-2xl border bg-card text-xs @2xl:row-span-3 @2xl:grid @2xl:grid-rows-subgrid @2xl:gap-y-0">
              <div className="space-y-2.5 border-b bg-muted/25 p-3.5">
                <h3 className="flex items-center gap-2 text-sm font-semibold">
                  <Icon aria-hidden className="size-4 text-primary" />{heading}
                </h3>
                <button type="button" aria-label={t(`domains.services.${role}`)} aria-haspopup="dialog"
                  aria-describedby={`${plusId}-${role}`}
                  disabled={busy} onClick={() => choose(role)}
                  className="flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-xl border bg-card p-2 text-left hover:border-primary/60 disabled:cursor-default">
                  {service && <ProviderBrandIcon driver={service.driver} size="sm" />}
                  <span className="min-w-0 flex-1">
                    <span className="block text-2xs text-muted-foreground">{t(`domains.services.${role}`)}</span>
                    <span id={`${plusId}-${role}`} className="block truncate font-medium">{service?.name ?? t('domains.services.pickAccount')}</span>
                  </span>
                  <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
                </button>
              </div>
              <div className="flex-1 space-y-2 px-3.5 py-3">
                {service ? (
                  <>
                    <h4 className="flex items-center justify-between gap-2 font-semibold">
                      {t(`providers.drivers.${service.driver}`)}
                      <Status className={cn('size-4 shrink-0 text-muted-foreground', service.status === 'ready' && 'text-success',
                        service.status === 'error' && 'text-destructive', service.status === 'action' && 'text-warning')}
                        aria-label={service.status === 'ready' ? t('domains.service.ready') : undefined} />
                    </h4>
                    <ServiceGuidance service={service} view={view} managed={managed && service.driver === 'cloudflare'}
                      dashboard={rows.find(row => row.key !== 'dmarc')?.dashboardUrl}
                      onRoute={onRoute} onSuggestSubdomain={onSuggestSubdomain} busy={busy} />
                  </>
                ) : <p className="text-muted-foreground">{t(inbound ? 'domains.services.noneReceiveHint' : 'domains.services.noneSendHint')}</p>}
                {rows.length > 0 && (
                  <ul className="divide-y divide-border/65">
                    {rows.map(row => {
                      // A routing change requires a specific choice before the Worker can take over.
                      const route = !routingChoice ? null : row.key === 'routingMode' ? 'addresses'
                        : row.key === 'catchAllTarget' ? 'all' : null
                      const actionLabel = route === 'addresses' ? t('providerSetup.cloudflare.routingAddresses')
                        : route === 'all' ? t('providerSetup.cloudflare.routingAll')
                        : undefined
                      const action = route ? () => onRoute(route)
                        : row.key === 'dropSuppressedRecipients' || (row.key === 'subaddressing' && view.plusApproval)
                          ? () => onAuto(row.key) : undefined
                      return (
                        <NativeRow key={row.key} row={row} busy={busy} onPick={() => choose(role)}
                          actionLabel={actionLabel} onAuto={action} />
                      )
                    })}
                  </ul>
                )}
              </div>
              <div className="space-y-2 rounded-b-2xl border-t bg-muted/20 p-3.5">
                <h4 className="font-semibold">{t('app.name')}</h4>
                {usage ? (
                  <div className="space-y-2">
                    <Link to="/inboxes" className="flex flex-wrap gap-x-3 font-medium text-primary underline-offset-4 hover:underline">
                      {inbound ? <>
                        <span>{t('developer.keyInboxCount', { count: usage.inboxes })}</span>
                        <span>{t('domains.services.aliasCount', { count: usage.aliases })}</span>
                      </> : t('domains.services.activeCount', { count: usage.active })}
                    </Link>
                    {inbound && <div className="flex flex-wrap justify-between gap-1">
                      <span>{t('inboxes.catchAllBadge')}</span>
                      <span className="break-all text-muted-foreground">{usage.catchAll ?? t('common.none')}</span>
                    </div>}
                  </div>
                ) : addresses.isError ? (
                  <Button size="sm" variant="outline" onClick={() => void addresses.refetch()}>{t('common.retry')}</Button>
                ) : <Skeleton className="h-4 w-32" />}
                {inbound ? (
                  <>
                    <div className="flex items-center justify-between gap-2">
                      <Label htmlFor={plusId} className="text-xs">{t('domains.services.plus')}</Label>
                      <Switch id={plusId} checked={plusEnabled}
                        disabled={busy} aria-busy={plus.isPending} aria-describedby={showPlusHint ? `${plusId}-hint` : undefined}
                        onCheckedChange={value => plus.mutate(value)} />
                    </div>
                    {showPlusHint && <PlusAddressingHint id={`${plusId}-hint`} domain={domain} native={view.native} />}
                    {plus.isError && <p role="alert" className="text-destructive">{errorText(plus.error, t('common.unexpectedError'))}</p>}
                  </>
                ) : <p className="text-muted-foreground">{t('domains.services.senderHint')}</p>}
              </div>
            </section>
          )
        })}
      </div>
      {picker && <DomainAccountPicker view={view} role={picker} onClose={() => choose()}
        onSaved={next => { choose(); onView(next) }} />}
    </div>
  )
}
