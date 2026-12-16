import type { DomainSetupView, ServiceLink } from '@openagentinbox/core'
import { formatTime } from '@openagentinbox/i18n'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  CircleDashed,
  Download,
  ExternalLink,
  Globe,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  Trash2,
  Wand2,
  XCircle,
} from 'lucide-react'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { ProviderBrandIcon } from '@/components/brand-icons'
import { SetupModeChoice, TestStep } from '@/components/mail-onboarding'
import { ProviderCapabilityBadges } from '@/components/provider-capability-badges'
import { DnsRecordsTable } from '@/components/dns-records-table'
import {
  errorText,
  NumberedStep,
  Stepper,
} from '@/components/provider-setup'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { CardContent, CardFooter } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useToast } from '@/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { usePreferences } from '@/lib/preferences'
import { cn } from '@/lib/utils'
import { useWorkspace } from '@/lib/workspace'
import {
  autoConfigureDomain,
  checkDomainSetup,
  connectDomainCloudflare,
  disconnectDomainDns,
  exportDomainZoneFile,
  getDomain,
  linkDomainServices,
  updateDomain,
} from '@/server/domains.functions'

export type { DomainSetupView }
type Connection = DomainSetupView['connections'][number]
type AutoResult = Awaited<ReturnType<typeof autoConfigureDomain>>
type Review = Extract<AutoResult, { status: 'needsConfirmation' }>
type RoutingChoice = 'addresses' | 'all'
type DriverKey = Connection['driver']

function useDriverName() {
  const { t } = useTranslation()
  return (driver: string) => t(`providers.drivers.${driver as DriverKey}`)
}

// ---------------------------------------------------------------------------
// Dialog
// ---------------------------------------------------------------------------

/** Continues setup for a domain already in the workspace. */
export function DomainSetupDialog({
  open, onOpenChange, domainId, onChanged,
}: { open: boolean; onOpenChange: (open: boolean) => void; domainId: string; onChanged: () => void }) {
  const { t } = useTranslation()
  const { organizationId } = useWorkspace()
  const navigate = useNavigate()
  const [step, setStep] = useState(2)
  const [view, setView] = useState<DomainSetupView | null>(null)
  const [checkedAt, setCheckedAt] = useState<Date | null>(null)

  function updateView(data: DomainSetupView) {
    setView(data)
    setCheckedAt(new Date())
    onChanged()
  }

  const check = useMutation({
    mutationFn: (routing?: RoutingChoice) =>
      checkDomainSetup({ data: { organizationId: organizationId!, domainId, routing } }),
    onSuccess: updateView,
  })

  useEffect(() => {
    if (!open || !organizationId) return
    setView(null)
    setCheckedAt(null)
    check.reset()
    setStep(2)
    check.mutate(undefined, { onSuccess: (data) => setStep(linkedProviderId(data.domain) ? 2 : 1) })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, organizationId, domainId])

  const labels: string[] = [t('domains.steps.domain'), t('metrics.filterProvider'), t('domains.steps.records')]
  const needsTest = view && awaitingTest(view)
  if (needsTest || step === 3) labels.push(t('onboarding.steps.test'))
  const title = view?.domain.name ?? t('common.loading')

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent padded={false} className="max-w-2xl">
        <DialogHeader
          className="border-b border-border/70 px-6 py-4 space-y-3"
          icon={<div className="inline-flex size-9 items-center justify-center rounded-xl bg-primary/12 text-primary"><Globe className="size-4.5" /></div>}
        >
          <DialogTitle className={cn(view && 'font-mono')}>{title}</DialogTitle>
          <DialogDescription>{t('domains.subtitle')}</DialogDescription>
          <Stepper labels={labels} current={step} />
        </DialogHeader>

        {!view && (
          <DialogBody>
            {check.isError ? (
              <Alert variant="destructive">
                <XCircle />
                <AlertDescription>{errorText(check.error, t('common.unexpectedError'))}</AlertDescription>
              </Alert>
            ) : (
              <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground">
                <Loader2 className="size-4 animate-spin" />
                <span>{t('domains.records.checking')}</span>
              </div>
            )}
          </DialogBody>
        )}

        {step === 1 && view && (
          <ServicesStep
            view={view}
            onSaved={(next) => { updateView(next); setStep(2) }}
          />
        )}

        {step === 2 && view && organizationId && (
          <RecordsStep
            organizationId={organizationId}
            view={view}
            onView={updateView}
            checkedAt={checkedAt}
            onChangeServices={() => setStep(1)}
            onContinue={needsTest ? () => setStep(3) : undefined}
            onClose={() => onOpenChange(false)}
          />
        )}
        {step === 3 && view && organizationId && (
          <TestStep organizationId={organizationId} variant="dialog" view={view}
            onDone={() => { check.mutate(undefined); onOpenChange(false) }}
            onOpenInbox={async (inbox) => {
              await navigate({ to: '/inbox', search: { view: 'inbox', inboxId: inbox.id } })
              onOpenChange(false)
            }} />
        )}
      </DialogContent>
    </Dialog>
  )
}

export function cleanDomainName(value: string) {
  return value.trim().replace(/^https?:\/\//i, '').replace(/[/?#].*$/, '').replace(/^.*@/, '').toLowerCase()
}

// ---------------------------------------------------------------------------
// Step 2: services
// ---------------------------------------------------------------------------

// A split legacy domain needs an explicit choice before its existing routes can change.
export function linkedProviderId({ receiveProviderId, sendProviderId }: Pick<DomainSetupView['domain'], 'receiveProviderId' | 'sendProviderId'>) {
  if (receiveProviderId && sendProviderId && receiveProviderId !== sendProviderId) return undefined
  return receiveProviderId ?? sendProviderId
}

function ServicesStep({
  view, onSaved,
}: { view: DomainSetupView; onSaved: (view: DomainSetupView) => void }) {
  const { t } = useTranslation()
  const linked = linkedProviderId(view.domain)
  const [providerId, setProviderId] = useState(linked)
  const [manual, setManual] = useState(view.manual ?? false)
  const connections = view.connections.filter((c) => c.enabled && (c.capabilities.receive || c.capabilities.send))
  const selected = connections.find((connection) => connection.id === providerId)
  const movesMail = view.mailHost && selected?.capabilities.receive && view.mailHost.id !== selected.driver

  const save = useMutation({
    mutationFn: (providerId: string | null) => linkDomainServices({
      data: { organizationId: view.domain.organizationId, domainId: view.domain.id, input: { providerId, manual: providerId ? manual : false } },
    }),
    onSuccess: onSaved,
  })

  return (
    <>
      <DialogBody className="space-y-5">
        <p className="text-sm text-muted-foreground">{t('providerSetup.chooserDescription')}</p>
        {linked === undefined && (
          <Alert variant="warning">
            <AlertTriangle />
            <AlertTitle>{t('domains.services.changeServices')}</AlertTitle>
            <AlertDescription>
              <div>{t('domains.service.receiving')} <strong>{view.services.receiving?.name}</strong></div>
              <div>{t('domains.service.sending')} <strong>{view.services.sending?.name}</strong></div>
            </AlertDescription>
          </Alert>
        )}
        <ServiceChoice
          connections={connections}
          selected={providerId}
          onSelect={setProviderId}
          service={linked ? view.services.receiving ?? view.services.sending : null}
        />
        {(selected || view.manual) && <SetupModeChoice manual={manual} onChange={setManual} disabled={save.isPending} />}
        {movesMail && view.mailHost && (
          <Alert variant="warning">
            <AlertTriangle />
            <AlertDescription>{t('domains.services.movesMail', { domain: view.domain.name, host: view.mailHost.name })}</AlertDescription>
          </Alert>
        )}
        {save.isError && (
          <Alert variant="destructive">
            <XCircle />
            <AlertDescription>{errorText(save.error, t('common.unexpectedError'))}</AlertDescription>
          </Alert>
        )}
      </DialogBody>
      <DialogFooter className="border-t border-border/70 bg-muted/30 px-6 py-3.5">
        <Button size="sm" onClick={() => providerId !== undefined && save.mutate(providerId)}
          disabled={save.isPending || (!selected && !(providerId === null && linked))}>
          {save.isPending && <Loader2 className="size-3.5 animate-spin" />}
          <span>{t('common.continue')}</span>
        </Button>
      </DialogFooter>
    </>
  )
}

export function ServiceChoice({
  connections, selected, onSelect, service,
}: {
  connections: Connection[]
  selected: string | null | undefined
  onSelect: (id: string | null) => void
  service: ServiceLink | null
}) {
  const { t } = useTranslation()
  const connection = connections.find((candidate) => candidate.id === selected)
  const unavailable = service && !connections.some((candidate) => candidate.id === service.id) ? service : null
  return (
    <div className="space-y-2">
      {(connections.length > 0 || service) && (
        <>
          <Label htmlFor="domain-provider">{t('metrics.filterProvider')}</Label>
          <Select value={selected ?? ''} onValueChange={(value) => onSelect(value === '__none__' ? null : value)}>
            <SelectTrigger id="domain-provider" className="w-full">
              <SelectValue placeholder={t('domains.services.none')}>{connection?.name ?? unavailable?.name}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {service && <SelectItem value="__none__">{t('domains.services.none')}</SelectItem>}
              {unavailable && <SelectItem value={unavailable.id} disabled>{unavailable.name}</SelectItem>}
              {connections.map((candidate) => (
                <SelectItem key={candidate.id} value={candidate.id}>{candidate.name}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </>
      )}
      {connection && (
        <>
          <ProviderCapabilityBadges capabilities={connection.capabilities} />
          <p className="text-xs text-muted-foreground">
            {t(connection.driver === 'cloudflare' ? 'domains.services.managedByCloudflare' : 'domains.services.needsDns')}
          </p>
        </>
      )}
      {selected && !connection && <p className="text-xs text-muted-foreground">{t('domains.services.turnedOff')}</p>}
      {!connections.length && (
        <Link to="/providers" className="text-xs font-medium text-primary underline-offset-4 hover:underline">
          {t('domains.services.addProvider')}
        </Link>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Step 3: DNS records
// ---------------------------------------------------------------------------

function awaitingTest(view: DomainSetupView) {
  const reason = view.services.receiving?.reason
  return reason === 'cloudflareAwaitingAddresses' || reason === 'awaitingInboundTest'
}

export function RecordsStep({
  organizationId, view, onView, variant = 'dialog', checkedAt, onContinue, onChangeServices, onClose,
}: {
  organizationId: string
  view: DomainSetupView
  onView: (view: DomainSetupView) => void
  variant?: 'page' | 'dialog'
  checkedAt?: Date | null
  onContinue?: () => void
  onChangeServices?: () => void
  onClose: () => void
}) {
  const { t } = useTranslation()
  const { locale, timezone } = usePreferences()
  const { notify } = useToast()
  const domainId = view.domain.id
  const domain = view.domain.name
  const manual = view.records.filter((record) => record.provider !== 'cloudflare')
  const pending = manual.some((record) => !record.optional && record.state !== 'ok')
  const managed = managedEmailService(view)
  const managedRecords = view.manual ? view.records.filter((record) => record.provider === 'cloudflare') : []
  const required = view.records.filter((record) => !record.optional)
  const requiredDone = required.filter((record) => record.state === 'ok').length
  const [lastCheck, setLastCheck] = useState(checkedAt ?? null)
  const automationReady = !view.manual && view.automation?.state === 'ready'
  const sending = view.services.sending
  const canContinue = view.ready || (awaitingTest(view)
    && view.domain.status === 'verified' && requiredDone === required.length
    && (!sending || sending.status === 'ready' || sending.status === 'info'))
  const canAutomate = !view.manual && Boolean(view.automation) && (pending || managed)
  const updateView = (next: DomainSetupView) => {
    setLastCheck(new Date())
    onView(next)
  }

  const { mutate: check, isPending: checking, error: checkError } = useMutation({
    mutationFn: (routing?: RoutingChoice) => checkDomainSetup({ data: { organizationId, domainId, routing } }),
    onSuccess: updateView,
  })
  const download = useMutation({
    mutationFn: () => exportDomainZoneFile({ data: { organizationId, domainId } }),
    onSuccess: ({ filename, content, included, manual }) => {
      if (included === 0 && manual.length === 0) {
        notify(t('dnsTable.zoneFile.nothing'))
        return
      }
      const url = URL.createObjectURL(new Blob([content], { type: 'text/plain' }))
      const link = document.createElement('a')
      link.href = url
      link.download = filename
      document.body.append(link)
      link.click()
      link.remove()
      setTimeout(() => URL.revokeObjectURL(url), 0)
    },
  })
  const manualCount = download.data?.manual.length ?? 0

  useEffect(() => {
    if (view.ready || checking) return
    const timer = setInterval(() => check(undefined), 30_000)
    return () => clearInterval(timer)
  }, [check, checking, view.ready])

  const onCheck = (routing?: RoutingChoice) => {
    if (!checking) check(routing)
  }
  const Body = variant === 'page' ? CardContent : DialogBody
  const Footer = variant === 'page' ? CardFooter : DialogFooter
  const error = checkError ?? download.error

  return (
    <>
      <Body className="space-y-5">
        {view.ready ? (
          <div className="flex items-start gap-3 rounded-xl border border-success-border bg-success-soft p-4">
            <CheckCircle2 className="mt-0.5 size-5 shrink-0 text-success" />
            <div className="min-w-0 space-y-2">
              <p className="text-sm font-semibold text-success-soft-foreground">{t('domains.records.readyTitle', { domain })}</p>
              {!onContinue && (
                <>
                  <p className="text-xs text-success-soft-foreground/90 leading-relaxed">{t('domains.records.readyHint')}</p>
                  <Button asChild size="sm">
                    <Link to="/inboxes" search={{ create: true, domainId }}>{t('domains.records.createInbox')}</Link>
                  </Button>
                </>
              )}
            </div>
          </div>
        ) : (
          <div className="space-y-1.5">
            {required.length > 0 && (
              <>
                <p className="text-xs font-medium">{t('domains.records.progress', { done: requiredDone, total: required.length })}</p>
                <div className="h-1.5 overflow-hidden rounded-full bg-muted" role="progressbar"
                  aria-label={t('domains.steps.records')} aria-valuenow={requiredDone} aria-valuemax={required.length}>
                  <div className="h-full rounded-full bg-primary" style={{ width: `${(requiredDone / required.length) * 100}%` }} />
                </div>
              </>
            )}
            {onContinue && !canContinue && <p className="text-xs text-muted-foreground leading-relaxed">{t('onboarding.dns.keepChecking')}</p>}
          </div>
        )}

        <ServicesStatus view={view} onCheck={onCheck} />

        {canAutomate && <Automation organizationId={organizationId} view={view} onView={updateView} />}

        {manual.length > 0 && (
          <details className="space-y-3" open={pending && !automationReady}>
            <summary className="cursor-pointer text-sm font-medium">{t('domains.steps.records')}</summary>
            {pending && (
              <div className="space-y-1">
                <p className="text-sm font-semibold">
                  {automationReady ? t('domains.records.manualTitleWithAutomation') : t('domains.records.manualTitle')}
                </p>
                {!automationReady && (
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-xs text-muted-foreground leading-relaxed">
                      {view.dnsHost
                        ? t('domains.records.dnsHostKnown', { domain, host: view.dnsHost.name })
                        : t('domains.records.dnsHostUnknown')}
                    </p>
                    {view.dnsHost?.url && (
                      <Button asChild variant="outline" size="sm" className="h-7">
                        <a href={view.dnsHost.url} target="_blank" rel="noreferrer">
                          <span>{t('domains.records.openHost', { host: view.dnsHost.name })}</span>
                          <ExternalLink className="size-3" />
                        </a>
                      </Button>
                    )}
                  </div>
                )}
              </div>
            )}
            <DnsRecordsTable records={manual} domain={domain} services={view.services} />
            {manualCount > 0 && (
              <Alert variant="warning">
                <AlertTriangle />
                <AlertTitle>{t('dnsTable.zoneFile.manualTitle')}</AlertTitle>
                <AlertDescription>{t('dnsTable.zoneFile.manualBody', { count: manualCount })}</AlertDescription>
              </Alert>
            )}
          </details>
        )}

        {managedRecords.length > 0 && (
          <details className="space-y-3" open={managedRecords.some((record) => record.state !== 'ok')}>
            <summary className="cursor-pointer text-sm font-medium">{t('domains.services.managedByCloudflare')}</summary>
            <DnsRecordsTable records={managedRecords} domain={domain} services={view.services} />
          </details>
        )}

        <CustomRecords organizationId={organizationId} domainId={domainId} domain={domain} />

        {!view.ready && !onContinue && <p className="text-2xs text-muted-foreground leading-relaxed">{t('domains.records.propagation')}</p>}
        {error && <Alert variant="destructive"><XCircle /><AlertDescription>{errorText(error, t('common.unexpectedError'))}</AlertDescription></Alert>}
      </Body>
      <Footer className="flex-wrap gap-2 border-t border-border/70 bg-muted/30 px-6 py-3.5 sm:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          {onChangeServices && <Button variant="ghost" size="sm" onClick={onChangeServices}>{t('domains.services.changeServices')}</Button>}
          {onContinue && <Button variant="ghost" size="sm" onClick={onClose}>{t('onboarding.dns.continueLater')}</Button>}
          {lastCheck && (
            <span className="text-2xs text-muted-foreground">
              {t('domains.records.lastChecked', { time: formatTime(lastCheck, locale, timezone) })}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {pending && <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="outline" size="sm" onClick={() => download.mutate()} disabled={download.isPending}>
                {download.isPending ? <Loader2 className="size-3.5 animate-spin" /> : <Download className="size-3.5" />}
                <span>{t('dnsTable.downloadZoneFile')}</span>
              </Button>
            </TooltipTrigger>
            <TooltipContent>{t('dnsTable.zoneFile.hint')}</TooltipContent>
          </Tooltip>}
          <Button variant="outline" size="sm" onClick={() => onCheck()} disabled={checking}>
            {checking ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
            <span>{checking ? t('domains.records.checking') : t('domains.records.check')}</span>
          </Button>
          {onContinue ? (
            <Button size="sm" onClick={onContinue} disabled={!canContinue}>{t('common.continue')}</Button>
          ) : (
            <Button size="sm" onClick={onClose}>{t('common.close')}</Button>
          )}
        </div>
      </Footer>
    </>
  )
}

function managedEmailService(view: DomainSetupView) {
  if (view.manual || view.automation?.state !== 'ready') return null
  const { sending, receiving } = view.services
  if (sending?.status === 'pending' && !sending.requiresDashboard && sending.reason === 'cloudflareManagesSending') return sending
  if (receiving?.reason === 'cloudflareRoutingOff' && !receiving.requiresDashboard
    && view.records.some((record) => record.provider === 'cloudflare' && record.group === 'receiving')) return receiving
  return null
}

function ServicesStatus({ view, onCheck }: { view: DomainSetupView; onCheck: (routing?: RoutingChoice) => void }) {
  const services = [view.services.receiving, view.services.sending].filter((service): service is ServiceLink => Boolean(service))
  if (!services.length) return null
  return (
    <ul className="divide-y divide-border/70 rounded-xl border border-border/80">
      {services.map((service) => (
        <ServiceRow key={`${service.role}-${service.id}`} service={service} manual={view.manual} managed={service === managedEmailService(view)} domain={view.domain.name} onCheck={onCheck} />
      ))}
    </ul>
  )
}

function ServiceRow({ service, manual, managed, domain, onCheck }: { service: ServiceLink; manual?: boolean; managed: boolean; domain: string; onCheck: (routing?: RoutingChoice) => void }) {
  const { t } = useTranslation()
  const driverName = useDriverName()
  const provider = driverName(service.driver)
  const routingChoice = service.reason === 'cloudflareCatchAllConflict' || service.reason === 'cloudflareRoutingChoice'
  const manualRouting = manual && service.driver === 'cloudflare' && service.role === 'receive'
  const message = service.status === 'error'
    ? t('domains.service.vendorError', { provider, message: service.message ?? '' })
    : manualRouting && (routingChoice || service.reason === 'cloudflareAwaitingAddresses') ? t('domains.service.manualRoutingCheck')
    : manual && (service.reason === 'resendNotAdded' || service.reason === 'sesNotAdded') ? t('onboarding.connect.manualHint')
    : service.reason === 'cloudflareCatchAllConflict' ? t('providerSetup.cloudflare.catchAllTitle')
    : service.reason === 'cloudflareRoutingChoice' ? t('providerSetup.cloudflare.routingTitle')
    : managed && service.reason === 'cloudflareManagesSending' ? t('domains.services.managedByCloudflare')
    : service.reason && service.reason !== 'vendorError'
      ? t(`domains.service.${service.reason}`)
      : service.status === 'pending'
        ? t('domains.service.pending', { provider })
        : null
  const Icon = service.status === 'ready' ? CheckCircle2 : service.status === 'error' ? XCircle
    : service.status === 'action' ? AlertTriangle : CircleDashed
  return (
    <li className="flex items-start gap-3 px-4 py-3">
      <ProviderBrandIcon driver={service.driver} size="sm" />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-2xs uppercase tracking-wide text-muted-foreground">
            {t(service.role === 'receive' ? 'domains.service.receiving' : 'domains.service.sending')}
          </span>
          <span className="truncate text-sm font-medium">{service.name}</span>
        </div>
        {message && <p className="text-xs text-muted-foreground leading-relaxed break-words">{message}</p>}
        {manualRouting && service.reason === 'awaitingInboundTest' && (
          <p className="text-xs text-muted-foreground">{t('domains.service.manualRoutingCheck')}</p>
        )}
        {!manual && routingChoice && (
          <div className="space-y-2">
            <p className="text-xs">{service.reason === 'cloudflareCatchAllConflict' && service.message
              ? t('providerSetup.cloudflare.catchAllBody', { target: service.message })
              : t('providerSetup.cloudflare.reviewRule', { domain })}</p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" onClick={() => onCheck('addresses')}>{t('providerSetup.cloudflare.routingAddresses')}</Button>
              <Button size="sm" onClick={() => onCheck('all')}>{t(service.reason === 'cloudflareCatchAllConflict' ? 'providerSetup.cloudflare.confirmReplace' : 'providerSetup.cloudflare.routingAll')}</Button>
            </div>
          </div>
        )}
        {!managed && ((manualRouting && service.status !== 'ready') || service.requiresDashboard || service.reason === 'cloudflareManagesSending' || service.reason === 'cloudflareSendingPermission' || service.reason === 'cloudflareRoutingOff') && (
          <Button asChild size="sm" variant="outline" className="h-7">
            <a href="https://dash.cloudflare.com/" target="_blank" rel="noreferrer">
              <span>{t('domains.service.openCloudflare')}</span>
              <ExternalLink className="size-3" />
            </a>
          </Button>
        )}
      </div>
      <Icon
        className={cn(
          'mt-0.5 size-4 shrink-0',
          service.status === 'ready' && 'text-success',
          service.status === 'error' && 'text-destructive',
          service.status === 'action' && 'text-warning',
          (service.status === 'pending' || service.status === 'info') && 'text-muted-foreground',
        )}
        aria-label={service.status === 'ready' ? t('domains.service.ready') : undefined}
      />
    </li>
  )
}

function Automation({ organizationId, view, onView }: {
  organizationId: string
  view: DomainSetupView
  onView: (view: DomainSetupView) => void
}) {
  const { t } = useTranslation()
  const domain = view.domain.name
  const [notice, setNotice] = useState<{ tone: 'success' | 'warning'; text: string } | null>(null)
  const [review, setReview] = useState<Review | null>(null)
  const [confirmed, setConfirmed] = useState(false)

  const run = useMutation({
    mutationFn: (input: { confirmationToken?: string; expiresAt?: string }) =>
      autoConfigureDomain({ data: { organizationId, domainId: view.domain.id, input } }),
    onSuccess: (result) => {
      setReview(null)
      setConfirmed(false)
      switch (result.status) {
        case 'needsConfirmation':
          setReview(result)
          setNotice(null)
          return
        case 'applied':
          setNotice(result.applied ? { tone: 'success', text: t('domains.automatic.applied', { count: result.applied }) } : null)
          break
        case 'done':
          setNotice({ tone: 'success', text: t('domains.automatic.nothingToDo') })
          break
        case 'zoneNotFound':
          setNotice({ tone: 'warning', text: t('domains.automatic.zoneNotFound', { domain }) })
          break
        case 'changed':
          setNotice({ tone: 'warning', text: t('domains.automatic.changed') })
          break
      }
      onView(result.view)
    },
  })

  const disconnect = useMutation({
    mutationFn: () => disconnectDomainDns({ data: { organizationId, domainId: view.domain.id } }),
    onSuccess: onView,
  })

  if (!view.automation) return null
  if (view.automation.state === 'needsToken') return <ConnectCloudflare organizationId={organizationId} view={view} onView={onView} />

  const managed = managedEmailService(view)
  if (review) {
    return (
      <section className="space-y-3 rounded-xl border border-warning-border bg-warning-soft/40 p-4">
        <div className="space-y-1">
          <p className="text-sm font-semibold">{t('domains.review.title')}</p>
          <p className="text-xs text-muted-foreground leading-relaxed">{t('domains.review.description', { domain })}</p>
        </div>
        {view.replacesMailHost && view.mailHost && (
          <Alert variant="warning">
            <AlertTriangle />
            <AlertDescription>{t('domains.review.movesMail', { host: view.mailHost.name })}</AlertDescription>
          </Alert>
        )}
        <ul className="space-y-1.5">
          {review.changes.map((change, index) => {
            const record = change.action === 'delete' ? change.before : change.after
            return (
              <li key={index} className="flex items-start gap-2 rounded-lg bg-card px-3 py-2 text-xs ring-1 ring-border/70">
                <Badge variant={change.action === 'delete' ? 'destructive' : change.action === 'update' ? 'warning' : 'success'} className="shrink-0">
                  {t(`domains.review.${change.action}`)}
                </Badge>
                <span className="min-w-0 font-mono break-all">
                  {record.type} {record.name}
                  {change.action === 'update' && <span className="text-muted-foreground line-through"> {change.before.content}</span>}
                  {' â†’ '}{record.priority !== undefined ? `${record.priority} ` : ''}{record.content}
                  {change.vendorManaged && <Badge variant="outline" className="ms-2 font-sans">{t('domains.review.vendorManaged')}</Badge>}
                </span>
              </li>
            )
          })}
        </ul>
        <label className="flex items-start gap-2 text-sm">
          <Checkbox checked={confirmed} onCheckedChange={(value) => setConfirmed(value === true)} className="mt-0.5" />
          <span>{t('domains.review.confirm')}</span>
        </label>
        {run.isError && <p role="alert" className="text-xs text-destructive">{errorText(run.error, t('common.unexpectedError'))}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={() => setReview(null)}>{t('common.cancel')}</Button>
          <Button
            size="sm"
            disabled={!confirmed || run.isPending}
            onClick={() => run.mutate({ confirmationToken: review.confirmationToken, expiresAt: review.expiresAt })}
          >
            {run.isPending && <Loader2 className="size-3.5 animate-spin" />}
            <span>{t('domains.review.apply')}</span>
          </Button>
        </div>
      </section>
    )
  }

  return (
    <section className="space-y-3 rounded-xl border border-primary/30 bg-accent/40 p-4">
      <div className="flex items-start gap-3">
        <ProviderBrandIcon driver="cloudflare" size="md" />
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-sm font-semibold">{managed ? managed.name : t('domains.automatic.title')}</p>
          <p className="text-xs text-muted-foreground leading-relaxed">{managed ? t(managed.role === 'receive' ? 'domains.service.receiving' : 'domains.service.sending') : t('domains.automatic.description', { domain })}</p>
        </div>
      </div>
      <Button className="w-full" onClick={() => run.mutate({})} disabled={run.isPending}>
        {run.isPending ? <Loader2 className="size-4 animate-spin" /> : <Wand2 className="size-4" />}
        <span>{run.isPending ? t('domains.automatic.working') : managed ? t('providers.automaticSetup') : t('domains.automatic.button')}</span>
      </Button>
      {notice && (
        <p className={cn('text-xs', notice.tone === 'success' ? 'text-success' : 'text-warning-soft-foreground')}>{notice.text}</p>
      )}
      {run.isError && <p className="text-xs text-destructive">{errorText(run.error, t('common.unexpectedError'))}</p>}
      {view.domain.dnsConnected && (
        <div className="flex items-center justify-between gap-2 text-2xs text-muted-foreground">
          <span className="flex items-center gap-1"><CheckCircle2 className="size-3 text-success" />{t('domains.automatic.connected')}</span>
          <button type="button" className="underline-offset-2 hover:underline cursor-pointer" onClick={() => disconnect.mutate()} disabled={disconnect.isPending}>
            {t('domains.automatic.disconnect')}
          </button>
        </div>
      )}
    </section>
  )
}

function ConnectCloudflare({ organizationId, view, onView }: {
  organizationId: string
  view: DomainSetupView
  onView: (view: DomainSetupView) => void
}) {
  const { t } = useTranslation()
  const domain = view.domain.name
  const [token, setToken] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const lastChecked = useRef('')

  const connect = useMutation({
    mutationFn: (apiToken: string) => connectDomainCloudflare({ data: { organizationId, domainId: view.domain.id, input: { apiToken } } }),
    onSuccess: (result) => {
      if (result.ok) {
        setProblem(null)
        onView(result.view)
        return
      }
      setProblem(result.problem === 'invalidToken' ? t('domains.connect.invalidToken')
        : result.problem === 'zoneNotFound' ? t('domains.connect.zoneNotFound', { domain })
          : result.message ?? t('common.unexpectedError'))
    },
    onError: (error) => setProblem(errorText(error, t('common.unexpectedError'))),
  })

  // Check the token as soon as it's pasted.
  useEffect(() => {
    const value = token.trim()
    if (value.length < 20 || value === lastChecked.current) return
    const timer = setTimeout(() => {
      lastChecked.current = value
      connect.mutate(value)
    }, 400)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token])

  return (
    <section className="space-y-4 rounded-xl border border-primary/30 bg-accent/40 p-4">
      <div className="flex items-start gap-3">
        <ProviderBrandIcon driver="cloudflare" size="md" />
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-sm font-semibold">{t('domains.connect.title')}</p>
          <p className="text-xs text-muted-foreground leading-relaxed">{t('domains.connect.description', { domain })}</p>
        </div>
      </div>
      <NumberedStep n={1}>
        <p>{t('domains.connect.step1')}</p>
        <Button asChild size="sm">
          <a href={view.automation?.tokenUrl} target="_blank" rel="noreferrer">
            <KeyRound className="size-3.5" />
            <span>{t('domains.connect.createToken')}</span>
            <ExternalLink className="size-3" />
          </a>
        </Button>
      </NumberedStep>
      <NumberedStep n={2}>
        <p>{t('domains.connect.step2')}</p>
        <Input
          value={token}
          onChange={(event) => { setToken(event.target.value); setProblem(null) }}
          placeholder={t('domains.connect.placeholder')}
          className="font-mono"
          autoComplete="off"
          spellCheck={false}
          aria-label={t('domains.connect.placeholder')}
        />
        {connect.isPending && (
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Loader2 className="size-3 animate-spin" />{t('domains.connect.checking')}
          </p>
        )}
        {problem && <p className="text-xs text-destructive">{problem}</p>}
      </NumberedStep>
    </section>
  )
}

// ---------------------------------------------------------------------------
// Extra records the user tracks themselves
// ---------------------------------------------------------------------------

type CustomInput =
  | { type: 'MX'; name: string; content: string; priority: number }
  | { type: 'TXT'; name: string; content: string }
  | { type: 'CNAME'; name: string; content: string }

function CustomRecords({ organizationId, domainId, domain }: { organizationId: string; domainId: string; domain: string }) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [type, setType] = useState<'MX' | 'TXT' | 'CNAME'>('TXT')
  const [host, setHost] = useState('')
  const [value, setValue] = useState('')
  const [priority, setPriority] = useState('10')

  const detail = useQuery({
    queryKey: ['domain-detail', organizationId, domainId],
    enabled: open,
    queryFn: () => getDomain({ data: { organizationId, domainId } }),
  })
  const custom = (detail.data?.dnsRecords ?? []).filter((record) =>
    record.details.source !== 'setup' && !(record.type === 'TXT' && record.name === `_openagentinbox.${domain}`)
    && (record.type === 'MX' || record.type === 'TXT' || record.type === 'CNAME'))
  const asInput = (record: (typeof custom)[number]): CustomInput => record.type === 'MX'
    ? { type: 'MX', name: record.name, content: record.value, priority: record.details.priority ?? 10 }
    : { type: record.type as 'TXT' | 'CNAME', name: record.name, content: record.value }

  const save = useMutation({
    mutationFn: (records: CustomInput[]) => updateDomain({ data: { organizationId, domainId, changes: { dnsRecords: records } } }),
    onSuccess: (data) => {
      queryClient.setQueryData(['domain-detail', organizationId, domainId], data)
      setHost('')
      setValue('')
    },
  })

  function add(event: FormEvent) {
    event.preventDefault()
    if (!host.trim() || !value.trim()) return
    const next: CustomInput = type === 'MX'
      ? { type, name: host.trim(), content: value.trim(), priority: Math.max(0, Math.min(65535, Number(priority) || 10)) }
      : { type, name: host.trim(), content: value.trim() }
    save.mutate([...custom.map(asInput), next])
  }

  return (
    <section className="space-y-2">
      <button
        type="button"
        className="flex w-full items-center justify-between rounded-lg px-1 py-1 text-left text-sm font-semibold text-muted-foreground hover:text-foreground cursor-pointer"
        onClick={() => setOpen((current) => !current)}
        aria-expanded={open}
      >
        <span>{t('domains.advanced.title')}</span>
        <ChevronDown className={cn('size-4 transition-transform', open && 'rotate-180')} />
      </button>
      {open && (
        <div className="space-y-3 rounded-xl border border-border/80 p-3.5">
          <p className="text-xs text-muted-foreground leading-relaxed">{t('domains.advanced.description')}</p>
          {detail.isLoading ? (
            <Loader2 className="size-4 animate-spin text-muted-foreground" />
          ) : custom.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t('domains.advanced.empty')}</p>
          ) : (
            <ul className="space-y-1.5">
              {custom.map((record) => (
                <li key={record.id} className="flex items-center gap-2 rounded-lg bg-muted/30 px-2.5 py-1.5 text-xs">
                  {record.status === 'verified' ? <CheckCircle2 className="size-3.5 shrink-0 text-success" />
                    : record.status === 'failed' ? <AlertTriangle className="size-3.5 shrink-0 text-warning" />
                      : <CircleDashed className="size-3.5 shrink-0 text-muted-foreground" />}
                  <span className="min-w-0 flex-1 truncate font-mono" title={`${record.type} ${record.name} ${record.value}`}>
                    {record.type} {record.name} â†’ {record.type === 'MX' ? `${record.details.priority ?? 10} ` : ''}{record.value}
                  </span>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="size-6 hover:bg-destructive-soft"
                    aria-label={t('common.remove')}
                    disabled={save.isPending}
                    onClick={() => save.mutate(custom.filter((other) => other.id !== record.id).map(asInput))}
                  >
                    <Trash2 className="size-3 text-destructive" />
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <form onSubmit={add} className="grid gap-2 sm:grid-cols-[6rem_1fr_1fr_auto]">
            <Select value={type} onValueChange={(next) => setType(next as 'MX' | 'TXT' | 'CNAME')}>
              <SelectTrigger aria-label={t('domains.records.fields.type')}><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="TXT">TXT</SelectItem>
                <SelectItem value="CNAME">CNAME</SelectItem>
                <SelectItem value="MX">MX</SelectItem>
              </SelectContent>
            </Select>
            <Input value={host} onChange={(event) => setHost(event.target.value)} placeholder={t('domains.advanced.hostPlaceholder')} className="font-mono text-xs" aria-label={t('domains.records.fields.host')} />
            <div className="flex gap-2">
              {type === 'MX' && (
                <Input value={priority} onChange={(event) => setPriority(event.target.value)} className="w-16 font-mono text-xs" inputMode="numeric" aria-label={t('domains.records.fields.priority')} />
              )}
              <Input value={value} onChange={(event) => setValue(event.target.value)} placeholder={t('domains.advanced.valuePlaceholder')} className="font-mono text-xs" aria-label={t('domains.records.fields.value')} />
            </div>
            <Button type="submit" variant="outline" disabled={save.isPending || !host.trim() || !value.trim()}>
              <Plus className="size-3.5" />
              <span>{t('domains.advanced.add')}</span>
            </Button>
          </form>
          {save.isError && <p className="text-xs text-destructive">{errorText(save.error, t('common.unexpectedError'))}</p>}
        </div>
      )}
    </section>
  )
}
