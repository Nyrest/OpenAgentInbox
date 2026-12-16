import type { DomainSetupView } from '@openagentinbox/core'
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
import { MailOnboardingFlow, TestStep } from '@/components/mail-onboarding'
import { DomainLanes } from '@/components/domain-lanes'
import { DnsRecordsTable } from '@/components/dns-records-table'
import {
  errorText,
  NumberedStep,
} from '@/components/provider-setup'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Skeleton } from '@/components/ui/skeleton'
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
  updateDomain,
} from '@/server/domains.functions'

export type { DomainSetupView }
type AutoResult = Awaited<ReturnType<typeof autoConfigureDomain>>
type Review = Extract<AutoResult, { status: 'needsConfirmation' }>
type RoutingChoice = 'addresses' | 'all'
// ---------------------------------------------------------------------------
// Dialog
// ---------------------------------------------------------------------------

/** Continues setup for a domain already in the workspace. */
export function DomainSetupDialog({
  open, onOpenChange, domainId, domainName, onChanged,
}: { open: boolean; onOpenChange: (open: boolean) => void; domainId: string; domainName?: string; onChanged: () => void }) {
  const { t } = useTranslation()
  const { organizationId } = useWorkspace()
  const navigate = useNavigate()
  const [testing, setTesting] = useState(false)
  const [subdomain, setSubdomain] = useState<string>()
  const [view, setView] = useState<DomainSetupView | null>(null)
  const [checkedAt, setCheckedAt] = useState<Date | null>(null)

  function updateView(data: DomainSetupView) {
    setView(data)
    setCheckedAt(new Date())
    onChanged()
  }

  const check = useMutation({
    mutationFn: () => checkDomainSetup({ data: { organizationId: organizationId!, domainId } }),
    onSuccess: updateView,
  })

  useEffect(() => {
    if (!open || !organizationId) return
    setView(null)
    setCheckedAt(null)
    check.reset()
    setTesting(false)
    setSubdomain(undefined)
    check.mutate()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, organizationId, domainId])

  const needsTest = view && awaitingTest(view)
  const title = subdomain ?? view?.domain.name ?? domainName ?? t('domains.title')

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent padded={false} className="max-w-4xl overflow-clip">
        <DialogHeader
          className="border-b border-border/70 px-5 py-4 pr-14"
          icon={<div className="inline-flex size-9 items-center justify-center rounded-xl bg-primary/12 text-primary"><Globe className="size-4.5" /></div>}
        >
          <DialogTitle className="break-all font-mono">{title}</DialogTitle>
          <DialogDescription>{t('domains.subtitle')}</DialogDescription>
        </DialogHeader>

        {!view && (
          <DialogBody>
            {check.isError ? (
              <Alert variant="destructive">
                <XCircle />
                <AlertDescription>{errorText(check.error, t('common.unexpectedError'))}</AlertDescription>
              </Alert>
            ) : (
              <div role="status" aria-label={t('domains.records.checking')}>
                <Skeleton className="h-48 w-full rounded-xl" />
              </div>
            )}
          </DialogBody>
        )}

        {subdomain && organizationId && (
          <MailOnboardingFlow organizationId={organizationId} variant="dialog" initialDomain={subdomain}
            onChanged={onChanged} onFinished={() => onOpenChange(false)} onCancel={() => setSubdomain(undefined)} />
        )}
        {!subdomain && !testing && view && organizationId && (
          <RecordsStep
            organizationId={organizationId}
            view={view}
            onView={updateView}
            checkedAt={checkedAt}
            onSuggestSubdomain={() => setSubdomain(`agents.${view.domain.name}`)}
            onContinue={needsTest ? () => setTesting(true) : undefined}
            onClose={() => onOpenChange(false)}
          />
        )}
        {testing && view && organizationId && (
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

function awaitingTest(view: DomainSetupView) {
  const reason = view.services.receiving?.reason
  return reason === 'cloudflareAwaitingAddresses' || reason === 'awaitingInboundTest'
}

export function RecordsStep({
  organizationId, view, onView, variant = 'dialog', checkedAt, onContinue, onSuggestSubdomain, onClose,
}: {
  organizationId: string
  view: DomainSetupView
  onView: (view: DomainSetupView) => void
  variant?: 'page' | 'dialog'
  checkedAt?: Date | null
  onContinue?: () => void
  onSuggestSubdomain?: () => void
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
  const needsManagedDns = view.native.some(row => row.fix === 'auto'
    && ['routingEnabled', 'sendingDomain', 'subaddressing'].includes(row.key))
  const canAutomate = !view.manual && Boolean(view.automation)
    && (pending || managed || (needsManagedDns && view.automation?.state === 'needsToken'))
  const updateView = (next: DomainSetupView) => {
    setLastCheck(new Date())
    onView(next)
  }

  const automation = useAutomation(organizationId, view, updateView)
  const result = automation.run.data
  const provisioned = result && result.view.domain.sendProviderId === view.domain.sendProviderId
    && (result.status === 'needsReview' || (result.status === 'applied' && result.providerAdjusted)) ? result : null
  const needsReview = provisioned?.status === 'needsReview'
  const canContinue = !needsReview && (view.ready || (awaitingTest(view)
    && view.domain.status === 'verified' && requiredDone === required.length
    && (!sending || sending.status === 'ready' || sending.status === 'info')))
  const { mutate: check, isPending: checking, error: checkError } = useMutation({
    mutationFn: (input: { routing?: RoutingChoice; prepareNative?: boolean }) =>
      checkDomainSetup({ data: { organizationId, domainId, ...input } }),
    onSuccess: next => {
      if (needsReview) automation.run.reset()
      updateView(next)
    },
  })
  const [editing, setEditing] = useState(false)
  const autoTarget = useRef<HTMLDivElement>(null)
  const busy = checking || automation.run.isPending || automation.disconnect.isPending || !!automation.review || editing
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
    if (view.ready || busy || needsReview || view.services.sending?.previewErrors?.length) return
    const timer = setInterval(() => check({}), 30_000)
    return () => clearInterval(timer)
  }, [check, busy, needsReview, view.ready, view.services.sending?.previewErrors])

  function applySettings(action: 'dns' | 'native') {
    if (busy) return
    if (action === 'dns' && view.automation?.state === 'needsToken') {
      autoTarget.current?.scrollIntoView({ block: 'nearest' })
      return
    }
    if (action === 'dns') automation.run.mutate({})
    else check({ prepareNative: true })
  }
  function onAuto(key: string) {
    const needsRouting = view.services.receiving?.reason === 'cloudflareRoutingOff'
      && ['routingMode', 'catchAllTarget'].includes(key)
    // Zone-wide plus addressing requires the signed review returned by autoConfigureDomain.
    applySettings(needsRouting || ['routingEnabled', 'sendingDomain', 'subaddressing'].includes(key) ? 'dns' : 'native')
  }
  useEffect(() => {
    if (automation.review || automation.run.isError || provisioned) autoTarget.current?.scrollIntoView({ block: 'nearest' })
  }, [automation.review, automation.run.isError, provisioned])
  const Body = variant === 'page' ? CardContent : DialogBody
  const Footer = variant === 'page' ? CardFooter : DialogFooter
  const error = checkError ?? download.error

  return (
    <>
      <Body className="space-y-5">
        {view.ready && !needsReview ? (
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
          <div className="space-y-1.5 empty:hidden">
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

        <DomainLanes managed={managed} view={view} onView={updateView} onSuggestSubdomain={onSuggestSubdomain}
          busy={busy} onEditing={setEditing} onAuto={onAuto}
          onPlusChanged={subaddressing => {
            onView({ ...view, domain: { ...view.domain, subaddressing } })
            check({})
          }}
          onRoute={routing => check({ routing, prepareNative: false })} />

        <div ref={autoTarget} className="space-y-3 empty:hidden">
          {provisioned && (
            <SendingRecordsNotice records={provisioned.provisionedRecords} needsReview={needsReview}
              adjusted={provisioned.providerAdjusted} />
          )}
          {(canAutomate || automation.review || automation.run.isError) && (
            <Automation organizationId={organizationId} view={view} onView={updateView}
              automation={automation} busy={busy} onStart={() => applySettings('dns')} />
          )}
        </div>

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

        {requiredDone < required.length && !onContinue && <p className="text-2xs text-muted-foreground leading-relaxed">{t('domains.records.propagation')}</p>}
        {error && <Alert variant="destructive"><XCircle /><AlertDescription>{errorText(error, t('common.unexpectedError'))}</AlertDescription></Alert>}
      </Body>
      <Footer className="flex-wrap gap-2 border-t border-border/70 bg-muted/30 px-6 py-3.5 sm:justify-between">
        <div className="flex flex-wrap items-center gap-2">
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
          <Button variant="outline" size="sm" onClick={() => check({})} disabled={busy}>
            {checking ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
            <span>{checking ? t('domains.records.checking') : t('domains.records.check')}</span>
          </Button>
          {onContinue ? (
            <Button size="sm" onClick={onContinue} disabled={busy || !canContinue}>{t('common.continue')}</Button>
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

function useAutomation(organizationId: string, view: DomainSetupView, onView: (view: DomainSetupView) => void) {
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
          onView(result.view)
          setNotice(null)
          return
        case 'applied':
          setNotice(result.applied && !result.providerAdjusted ? { tone: 'success', text: t('domains.automatic.applied', { count: result.applied }) } : null)
          break
        case 'needsReview':
          setNotice(null)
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

  return { run, review, setReview, confirmed, setConfirmed, notice, disconnect }
}

type DnsChange = Review['changes'][number]
type DnsRecord = Extract<DnsChange, { action: 'create' }>['after']

function DnsRecordValue({ record }: { record: DnsRecord }) {
  const { t } = useTranslation()
  return (
    <span className="block min-w-0 break-all font-mono">
      <span className="block font-medium">{record.type} {record.name}</span>
      <span className="block">{record.content}</span>
      <span className="flex flex-wrap gap-x-3 font-sans text-2xs text-muted-foreground">
        {record.priority !== undefined && <span>{t('dnsTable.priority', { n: record.priority })}</span>}
        {record.ttl !== undefined && <span>{t('domains.review.ttl', { value: record.ttl })}</span>}
      </span>
    </span>
  )
}

export function SendingRecordsNotice({ records, needsReview, adjusted }: {
  records: DnsRecord[]
  needsReview: boolean
  adjusted: boolean
}) {
  const { t } = useTranslation()
  return (
    <section role={needsReview ? 'alert' : 'status'}
      className={cn('space-y-3 rounded-xl border p-4', needsReview ? 'border-warning-border bg-warning-soft/40' : 'bg-muted/40')}>
      {needsReview && <p className="text-sm font-medium">{t('domains.review.needsReview')}</p>}
      {adjusted && (!needsReview || records.length > 0) && (
        <p className="text-sm">{t('domains.review.adjusted')}</p>
      )}
      {records.length > 0 && (
        <ul className="space-y-1.5">
          {records.map((record, i) => (
            <li key={i} className="rounded-lg bg-card px-3 py-2 text-xs ring-1 ring-border/70">
              <DnsRecordValue record={record} />
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

export function DnsChangeReview({ view, changes, enableSubaddressing }: {
  view: DomainSetupView
  changes: DnsChange[]
  enableSubaddressing: boolean
}) {
  const { t } = useTranslation()
  const existing = changes.some(change => change.action !== 'create')
  const sending = view.services.sending?.reason === 'cloudflareManagesSending'
  return (
    <>
      <div className="space-y-1">
        <p className="text-sm font-semibold">
          {t(!changes.length ? 'domains.services.plus' : existing ? 'domains.review.title' : 'domains.review.addTitle')}
        </p>
        {changes.length > 0 && (
          <p className="text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
            {t(existing ? 'domains.review.description' : 'domains.review.addDescription', { domain: view.domain.name })}
          </p>
        )}
        {sending && <p className="text-xs leading-relaxed">{t('domains.review.managedSending')}</p>}
      </div>
      {enableSubaddressing && (
        <Alert variant="warning"><AlertTriangle /><AlertDescription>{t('domains.services.zoneConfirm')}</AlertDescription></Alert>
      )}
      {existing && view.replacesMailHost && view.mailHost && (
        <Alert variant="warning">
          <AlertTriangle />
          <AlertDescription>{t('domains.review.movesMail', { host: view.mailHost.name })}</AlertDescription>
        </Alert>
      )}
      {changes.length > 0 && (
        <ul className="space-y-1.5">
          {changes.map((change, index) => (
            <li key={index} className="space-y-1.5 rounded-lg bg-card px-3 py-2 text-xs ring-1 ring-border/70">
              <div className="flex flex-wrap gap-1.5">
                <Badge variant={change.action === 'delete' ? 'destructive' : change.action === 'update' ? 'warning' : 'success'}>
                  {t(`domains.review.${change.action}`)}
                </Badge>
                {change.vendorManaged && <Badge variant="outline">{t('domains.review.vendorManaged')}</Badge>}
              </div>
              {change.action === 'update' && <del className="block text-muted-foreground"><DnsRecordValue record={change.before} /></del>}
              <DnsRecordValue record={change.action === 'delete' ? change.before : change.after} />
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

function Automation({ organizationId, view, onView, automation, busy, onStart }: {
  organizationId: string
  view: DomainSetupView
  onView: (view: DomainSetupView) => void
  automation: ReturnType<typeof useAutomation>
  busy: boolean
  onStart: () => void
}) {
  const { t } = useTranslation()
  const domain = view.domain.name
  const { run, review, setReview, confirmed, setConfirmed, notice, disconnect } = automation
  if (!view.automation && !review && !run.isError) return null
  if (view.automation?.state === 'needsToken') return <ConnectCloudflare organizationId={organizationId} view={view} onView={onView} />

  const managed = managedEmailService(view)
  if (review) {
    return (
      <section className="space-y-3 rounded-xl border border-warning-border bg-warning-soft/40 p-4">
        <DnsChangeReview view={view} changes={review.changes} enableSubaddressing={review.enableSubaddressing} />
        <label className="flex items-start gap-2 text-sm">
          <Checkbox checked={confirmed} onCheckedChange={(value) => setConfirmed(value === true)} className="mt-0.5" />
          <span>{t('domains.review.confirm')}</span>
        </label>
        {run.isError && <p role="alert" className="text-xs text-destructive">{errorText(run.error, t('common.unexpectedError'))}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" size="sm" disabled={run.isPending} onClick={() => setReview(null)}>{t('common.cancel')}</Button>
          <Button
            size="sm"
            loading={run.isPending} disabled={!confirmed}
            onClick={() => run.mutate({ confirmationToken: review.confirmationToken, expiresAt: review.expiresAt })}
          >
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
      <Button className="w-full" onClick={onStart} disabled={busy}>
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
          <button type="button" className="underline-offset-2 hover:underline cursor-pointer" onClick={() => disconnect.mutate()} disabled={busy}>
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
                    {record.type} {record.name} → {record.type === 'MX' ? `${record.details.priority ?? 10} ` : ''}{record.value}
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
