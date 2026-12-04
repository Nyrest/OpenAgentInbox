import { formatTime } from '@openagentinbox/i18n'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  CircleDashed,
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
import { CopyButton } from '@/components/copy-button'
import {
  CloudflareSetupDialog,
  errorText,
  NumberedStep,
  ProviderChooserDialog,
  SesSetupDialog,
  Stepper,
  useCloudflareRepair,
  type SetupChoice,
} from '@/components/provider-setup'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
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
import { usePreferences } from '@/lib/preferences'
import { cn } from '@/lib/utils'
import { useWorkspace } from '@/lib/workspace'
import {
  autoConfigureDomain,
  checkDomainSetup,
  connectDomainCloudflare,
  createDomain,
  disconnectDomainDns,
  getDomain,
  linkDomainServices,
  updateDomain,
} from '@/server/domains.functions'

export type DomainSetupView = Awaited<ReturnType<typeof checkDomainSetup>>
type SetupRecord = DomainSetupView['records'][number]
type ServiceLink = NonNullable<DomainSetupView['services']['receiving']>
type Connection = DomainSetupView['connections'][number]
type AutoResult = Awaited<ReturnType<typeof autoConfigureDomain>>
type Review = Extract<AutoResult, { status: 'needsConfirmation' }>
type DriverKey = 'cloudflare' | 'resend' | 'ses' | 'smtp' | 'imap' | 'pop3'

const NO_DNS_DRIVERS = new Set(['imap', 'pop3', 'smtp'])

function useDriverName() {
  const { t } = useTranslation()
  return (driver: string) => t(`providers.drivers.${driver as DriverKey}`)
}

// ---------------------------------------------------------------------------
// Dialog
// ---------------------------------------------------------------------------

/** Adds a domain (domainId null) or continues setting one up, step by step. */
export function DomainSetupDialog({
  open, onOpenChange, domainId, onChanged,
}: { open: boolean; onOpenChange: (open: boolean) => void; domainId: string | null; onChanged: () => void }) {
  const { t } = useTranslation()
  const { organizationId } = useWorkspace()
  const [step, setStep] = useState(0)
  const [currentId, setCurrentId] = useState<string | null>(domainId)
  const [view, setView] = useState<DomainSetupView | null>(null)
  const [name, setName] = useState('')
  const [checkedAt, setCheckedAt] = useState<Date | null>(null)

  const check = useMutation({
    mutationFn: (id: string) => checkDomainSetup({ data: { organizationId: organizationId!, domainId: id } }),
    onSuccess: (data) => {
      setView(data)
      setCheckedAt(new Date())
      onChanged()
    },
  })

  useEffect(() => {
    if (!open) return
    setCurrentId(domainId)
    setView(null)
    setName('')
    setCheckedAt(null)
    create.reset()
    check.reset()
    if (domainId) {
      setStep(2)
      check.mutate(domainId, {
        onSuccess: (data) => setStep(data.services.receiving || data.services.sending ? 2 : 1),
      })
    } else {
      setStep(0)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, domainId])

  const create = useMutation({
    mutationFn: (value: string) => createDomain({ data: { organizationId: organizationId!, domain: { name: value.trim() } } }),
    onSuccess: (created) => {
      setCurrentId(created.id)
      onChanged()
      check.mutate(created.id, { onSuccess: () => setStep(1) })
    },
  })

  const labels = [t('domains.steps.domain'), t('domains.steps.services'), t('domains.steps.records')]
  const title = view?.domain.name ?? (domainId ? t('common.loading') : t('domains.addDomain'))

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

        {step === 0 && (
          <NameStep
            value={name}
            onChange={setName}
            busy={create.isPending || check.isPending}
            error={create.isError ? errorText(create.error, t('common.unexpectedError')) : null}
            onSubmit={() => create.mutate(name)}
            onCancel={() => onOpenChange(false)}
          />
        )}

        {step > 0 && !view && (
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
            onSaved={(next) => { setView(next); setCheckedAt(new Date()); onChanged(); setStep(2) }}
            onRefresh={() => currentId && check.mutate(currentId)}
            onBack={domainId ? undefined : () => setStep(0)}
          />
        )}

        {step === 2 && view && currentId && (
          <RecordsStep
            view={view}
            onView={(next) => { setView(next); setCheckedAt(new Date()); onChanged() }}
            checking={check.isPending}
            checkedAt={checkedAt}
            onCheck={() => check.mutate(currentId)}
            onChangeServices={() => setStep(1)}
            onClose={() => onOpenChange(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

// ---------------------------------------------------------------------------
// Step 1: domain name
// ---------------------------------------------------------------------------

function NameStep({
  value, onChange, busy, error, onSubmit, onCancel,
}: { value: string; onChange: (value: string) => void; busy: boolean; error: string | null; onSubmit: () => void; onCancel: () => void }) {
  const { t } = useTranslation()
  const cleaned = value.trim().replace(/^https?:\/\//i, '').replace(/^.*@/, '').replace(/\/.*$/, '')
  return (
    <form
      onSubmit={(event: FormEvent) => {
        event.preventDefault()
        if (cleaned !== value) onChange(cleaned)
        onSubmit()
      }}
    >
      <DialogBody className="space-y-4">
        <p className="text-sm font-semibold">{t('domains.name.title')}</p>
        <div className="space-y-1.5">
          <Label htmlFor="domain-name">{t('domains.name.label')}</Label>
          <Input
            id="domain-name"
            className="font-mono"
            value={value}
            onChange={(event) => onChange(event.target.value)}
            placeholder={t('domains.name.placeholder')}
            autoFocus
            autoComplete="off"
            spellCheck={false}
            inputMode="url"
          />
          <p className="text-xs text-muted-foreground leading-relaxed">{t('domains.name.hint')}</p>
        </div>
        {error && (
          <Alert variant="destructive">
            <XCircle />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
      </DialogBody>
      <DialogFooter className="border-t border-border/70 bg-muted/30 px-6 py-3.5">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>{t('common.cancel')}</Button>
        <Button type="submit" size="sm" disabled={busy || cleaned.length < 3}>
          {busy && <Loader2 className="size-3.5 animate-spin" />}
          <span>{t('common.continue')}</span>
        </Button>
      </DialogFooter>
    </form>
  )
}

// ---------------------------------------------------------------------------
// Step 2: services
// ---------------------------------------------------------------------------

function ServicesStep({
  view, onSaved, onRefresh, onBack,
}: { view: DomainSetupView; onSaved: (view: DomainSetupView) => void; onRefresh: () => void; onBack?: () => void }) {
  const { t } = useTranslation()
  const { organizationId } = useWorkspace()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [receiving, setReceiving] = useState<string | null>(view.services.receiving?.id ?? null)
  const [sending, setSending] = useState<string | null>(view.services.sending?.id ?? null)
  const [chooserOpen, setChooserOpen] = useState(false)
  const [wizard, setWizard] = useState<'cloudflare' | 'ses' | null>(null)
  const domain = view.domain.name

  // Provider wizards link the domain on their own; pick up their choices when the view refreshes.
  useEffect(() => {
    setReceiving((current) => current ?? view.services.receiving?.id ?? null)
    setSending((current) => current ?? view.services.sending?.id ?? null)
  }, [view.services.receiving?.id, view.services.sending?.id])

  const save = useMutation({
    mutationFn: () => linkDomainServices({ data: { organizationId: organizationId!, domainId: view.domain.id, input: { receiving, sending } } }),
    onSuccess: onSaved,
  })

  const inbound = view.connections.filter((connection) => connection.direction === 'inbound')
  const outbound = view.connections.filter((connection) => connection.direction === 'outbound')
  const chosenReceiving = inbound.find((connection) => connection.id === receiving)
  const movesMail = Boolean(view.mailHost && chosenReceiving && !NO_DNS_DRIVERS.has(chosenReceiving.driver)
    && view.mailHost.id !== chosenReceiving.driver)

  function choose(choice: SetupChoice) {
    setChooserOpen(false)
    if (choice === 'cloudflare') setWizard('cloudflare')
    else if (choice === 'ses') setWizard('ses')
    else void navigate({ to: '/providers' })
  }

  function finished() {
    void queryClient.invalidateQueries({ queryKey: ['providers', organizationId] })
    onRefresh()
  }

  const wizards = (
    <>
      <ProviderChooserDialog open={chooserOpen} onOpenChange={setChooserOpen} onChoose={choose} />
      <CloudflareSetupDialog open={wizard === 'cloudflare'} onOpenChange={(open) => !open && setWizard(null)} onFinished={finished} domain={domain} />
      <SesSetupDialog open={wizard === 'ses'} onOpenChange={(open) => !open && setWizard(null)} onFinished={finished} domain={domain} />
    </>
  )

  if (!view.connections.length) {
    return (
      <>
        <DialogBody className="space-y-4">
          <div className="space-y-1">
            <p className="text-sm font-semibold">{t('domains.services.noConnectionsTitle')}</p>
            <p className="text-xs text-muted-foreground leading-relaxed">{t('domains.services.noConnectionsHint')}</p>
          </div>
          <Button className="w-full" onClick={() => setChooserOpen(true)}>
            <Plus className="size-3.5" />
            <span>{t('domains.services.connectAnother')}</span>
          </Button>
        </DialogBody>
        {onBack && (
          <DialogFooter className="border-t border-border/70 bg-muted/30 px-6 py-3.5">
            <Button variant="ghost" size="sm" onClick={onBack}>{t('common.back')}</Button>
          </DialogFooter>
        )}
        {wizards}
      </>
    )
  }

  return (
    <>
      <DialogBody className="space-y-5">
        <div className="space-y-1">
          <p className="text-sm font-semibold">{t('domains.services.title', { domain })}</p>
          <p className="text-xs text-muted-foreground leading-relaxed">{t('domains.services.description')}</p>
        </div>

        <ServiceChoice
          label={t('domains.services.receive')}
          connections={inbound}
          selected={receiving}
          onSelect={setReceiving}
          noneHint={t('domains.services.noneReceiveHint')}
        />
        {movesMail && view.mailHost && (
          <Alert variant="warning">
            <AlertTriangle />
            <AlertDescription>{t('domains.services.movesMail', { domain, host: view.mailHost.name })}</AlertDescription>
          </Alert>
        )}

        <ServiceChoice
          label={t('domains.services.send')}
          connections={outbound}
          selected={sending}
          onSelect={setSending}
          noneHint={t('domains.services.noneSendHint')}
        />

        <Button variant="outline" size="sm" onClick={() => setChooserOpen(true)}>
          <Plus className="size-3.5" />
          <span>{t('domains.services.connectAnother')}</span>
        </Button>

        {save.isError && (
          <Alert variant="destructive">
            <XCircle />
            <AlertDescription>{errorText(save.error, t('common.unexpectedError'))}</AlertDescription>
          </Alert>
        )}
      </DialogBody>
      <DialogFooter className="border-t border-border/70 bg-muted/30 px-6 py-3.5 sm:justify-between">
        {onBack ? <Button variant="ghost" size="sm" onClick={onBack}>{t('common.back')}</Button> : <span />}
        <Button size="sm" onClick={() => save.mutate()} disabled={save.isPending}>
          {save.isPending && <Loader2 className="size-3.5 animate-spin" />}
          <span>{t('common.continue')}</span>
        </Button>
      </DialogFooter>
      {wizards}
    </>
  )
}

function ServiceChoice({
  label, connections, selected, onSelect, noneHint,
}: { label: string; connections: Connection[]; selected: string | null; onSelect: (id: string | null) => void; noneHint: string }) {
  const { t } = useTranslation()
  const driverName = useDriverName()
  const hintFor = (connection: Connection) => {
    if (!connection.enabled) return t('domains.services.turnedOff')
    if (NO_DNS_DRIVERS.has(connection.driver)) return t('domains.services.noDnsNeeded')
    if (connection.driver === 'cloudflare') return t('domains.services.managedByCloudflare')
    return t('domains.services.needsDns')
  }
  return (
    <fieldset className="space-y-2">
      <legend className="eyebrow mb-2">{label}</legend>
      <div className="grid gap-2 sm:grid-cols-2">
        {connections.map((connection) => (
          <ChoiceCard
            key={connection.id}
            selected={selected === connection.id}
            onSelect={() => onSelect(connection.id)}
            icon={<ProviderBrandIcon driver={connection.driver} size="sm" />}
            title={connection.name}
            subtitle={driverName(connection.driver)}
            hint={hintFor(connection)}
          />
        ))}
        <ChoiceCard
          selected={selected === null}
          onSelect={() => onSelect(null)}
          icon={<div className="inline-flex size-7 items-center justify-center rounded-lg bg-muted text-muted-foreground"><CircleDashed className="size-3.5" /></div>}
          title={t('domains.services.none')}
          hint={noneHint}
        />
      </div>
    </fieldset>
  )
}

function ChoiceCard({
  selected, onSelect, icon, title, subtitle, hint,
}: { selected: boolean; onSelect: () => void; icon: React.ReactNode; title: string; subtitle?: string; hint: string }) {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      className={cn(
        'flex w-full items-start gap-3 rounded-xl border p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer',
        selected ? 'border-primary/50 bg-accent/60 ring-1 ring-primary/30' : 'border-border/80 hover:bg-muted/60',
      )}
    >
      <span className="shrink-0">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className="truncate text-sm font-medium">{title}</span>
          {selected && <CheckCircle2 className="size-3.5 shrink-0 text-primary" />}
        </span>
        {subtitle && <span className="block text-2xs text-muted-foreground">{subtitle}</span>}
        <span className="mt-1 block text-xs text-muted-foreground leading-relaxed">{hint}</span>
      </span>
    </button>
  )
}

// ---------------------------------------------------------------------------
// Step 3: DNS records
// ---------------------------------------------------------------------------

function RecordsStep({
  view, onView, checking, checkedAt, onCheck, onChangeServices, onClose,
}: {
  view: DomainSetupView
  onView: (view: DomainSetupView) => void
  checking: boolean
  checkedAt: Date | null
  onCheck: () => void
  onChangeServices: () => void
  onClose: () => void
}) {
  const { t } = useTranslation()
  const { locale, timezone } = usePreferences()
  const domain = view.domain.name
  const pending = view.records.filter((record) => record.state !== 'ok')
  const done = view.records.filter((record) => record.state === 'ok')
  const required = view.records.filter((record) => !record.optional)
  const requiredDone = required.filter((record) => record.state === 'ok').length
  const [showDone, setShowDone] = useState(false)
  const automationReady = view.automation?.state === 'ready'

  // Keep checking in the background while records are still on their way.
  const onCheckRef = useRef(onCheck)
  onCheckRef.current = onCheck
  useEffect(() => {
    if (view.ready) return
    const timer = setInterval(() => onCheckRef.current(), 30_000)
    return () => clearInterval(timer)
  }, [view.ready])

  return (
    <>
      <DialogBody className="space-y-5">
        {view.ready ? (
          <div className="flex items-start gap-3 rounded-xl border border-success-border bg-success-soft p-4">
            <CheckCircle2 className="mt-0.5 size-5 shrink-0 text-success" />
            <div className="min-w-0 space-y-2">
              <p className="text-sm font-semibold text-success-soft-foreground">{t('domains.records.readyTitle', { domain })}</p>
              <p className="text-xs text-success-soft-foreground/90 leading-relaxed">{t('domains.records.readyHint')}</p>
              <Button asChild size="sm">
                <Link to="/inboxes">{t('domains.records.createInbox')}</Link>
              </Button>
            </div>
          </div>
        ) : required.length > 0 && (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium">{t('domains.records.progress', { done: requiredDone, total: required.length })}</span>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-muted">
              <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${(requiredDone / required.length) * 100}%` }} />
            </div>
          </div>
        )}

        <ServicesStatus view={view} onCheck={onCheck} />

        {pending.length > 0 && <Automation view={view} onView={onView} />}

        {pending.length > 0 && (
          <section className="space-y-3">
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
            <div className="space-y-2">
              {pending.map((record) => <RecordCard key={record.id} record={record} domain={domain} />)}
            </div>
          </section>
        )}

        {done.length > 0 && (
          <section className="space-y-2">
            <button
              type="button"
              className="flex w-full items-center justify-between rounded-lg px-1 py-1 text-left text-sm font-semibold hover:text-primary cursor-pointer"
              onClick={() => setShowDone((value) => !value)}
              aria-expanded={showDone}
            >
              <span className="flex items-center gap-2">
                <CheckCircle2 className="size-4 text-success" />
                {t('domains.records.doneTitle')} · {done.length}
              </span>
              <ChevronDown className={cn('size-4 transition-transform', showDone && 'rotate-180')} />
            </button>
            {showDone && (
              <div className="space-y-2">
                {done.map((record) => <RecordCard key={record.id} record={record} domain={domain} />)}
              </div>
            )}
          </section>
        )}

        <CustomRecords domainId={view.domain.id} domain={domain} />

        {!view.ready && <p className="text-2xs text-muted-foreground leading-relaxed">{t('domains.records.propagation')}</p>}
      </DialogBody>
      <DialogFooter className="border-t border-border/70 bg-muted/30 px-6 py-3.5 sm:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="ghost" size="sm" onClick={onChangeServices}>{t('domains.services.changeServices')}</Button>
          {checkedAt && (
            <span className="text-2xs text-muted-foreground">
              {t('domains.records.lastChecked', { time: formatTime(checkedAt, locale, timezone) })}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={onCheck} disabled={checking}>
            <RefreshCw className={cn('size-3.5', checking && 'animate-spin')} />
            <span>{checking ? t('domains.records.checking') : t('domains.records.check')}</span>
          </Button>
          <Button size="sm" onClick={onClose}>{t('common.close')}</Button>
        </div>
      </DialogFooter>
    </>
  )
}

function ServicesStatus({ view, onCheck }: { view: DomainSetupView; onCheck: () => void }) {
  const services = [view.services.receiving, view.services.sending].filter((service): service is ServiceLink => Boolean(service))
  if (!services.length) return null
  return (
    <ul className="divide-y divide-border/70 rounded-xl border border-border/80">
      {services.map((service) => <ServiceRow key={`${service.direction}-${service.id}`} service={service} onCheck={onCheck} />)}
    </ul>
  )
}

function ServiceRow({ service, onCheck }: { service: ServiceLink; onCheck: () => void }) {
  const { t } = useTranslation()
  const driverName = useDriverName()
  const repair = useCloudflareRepair(onCheck)
  const provider = driverName(service.driver)
  const message = service.status === 'error'
    ? t('domains.service.vendorError', { provider, message: service.message ?? '' })
    : service.reason && service.reason !== 'noDnsNeeded' && service.reason !== 'vendorError'
      ? t(`domains.service.${service.reason}`)
      : service.status === 'pending'
        ? t('domains.service.pending', { provider })
        : service.reason === 'noDnsNeeded' ? t('domains.service.noDnsNeeded') : null
  const Icon = service.status === 'ready' ? CheckCircle2 : service.status === 'error' ? XCircle
    : service.status === 'action' ? AlertTriangle : CircleDashed
  return (
    <li className="flex items-start gap-3 px-4 py-3">
      <ProviderBrandIcon driver={service.driver} size="sm" />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-2xs uppercase tracking-wide text-muted-foreground">
            {t(service.direction === 'inbound' ? 'domains.service.receiving' : 'domains.service.sending')}
          </span>
          <span className="truncate text-sm font-medium">{service.name}</span>
        </div>
        {message && <p className="text-xs text-muted-foreground leading-relaxed break-words">{message}</p>}
        {service.reason === 'cloudflareRoutingOff' && (
          <Button size="sm" variant="outline" className="h-7" disabled={repair.isPending} onClick={() => repair.mutate(service.id)}>
            {repair.isPending ? <Loader2 className="size-3 animate-spin" /> : <Wand2 className="size-3" />}
            <span>{t('domains.service.fixRouting')}</span>
          </Button>
        )}
        {service.reason === 'cloudflareManagesSending' && (
          <Button asChild size="sm" variant="outline" className="h-7">
            <a href="https://dash.cloudflare.com/" target="_blank" rel="noreferrer">
              <span>{t('domains.service.openCloudflare')}</span>
              <ExternalLink className="size-3" />
            </a>
          </Button>
        )}
        {repair.isError && <p className="text-xs text-destructive">{errorText(repair.error, t('common.unexpectedError'))}</p>}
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

function Automation({ view, onView }: { view: DomainSetupView; onView: (view: DomainSetupView) => void }) {
  const { t } = useTranslation()
  const { organizationId } = useWorkspace()
  const domain = view.domain.name
  const [notice, setNotice] = useState<{ tone: 'success' | 'warning'; text: string } | null>(null)
  const [review, setReview] = useState<Review | null>(null)
  const [confirmed, setConfirmed] = useState(false)

  const run = useMutation({
    mutationFn: (input: { confirmationToken?: string; expiresAt?: string }) =>
      autoConfigureDomain({ data: { organizationId: organizationId!, domainId: view.domain.id, input } }),
    onSuccess: (result) => {
      setReview(null)
      setConfirmed(false)
      switch (result.status) {
        case 'needsConfirmation':
          setReview(result)
          setNotice(null)
          return
        case 'applied':
          setNotice({ tone: 'success', text: t('domains.automatic.applied', { count: result.applied }) })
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
        case 'needsOwnership':
          setNotice({ tone: 'warning', text: t('domains.automatic.needsOwnership') })
          break
      }
      onView(result.view)
    },
  })

  const disconnect = useMutation({
    mutationFn: () => disconnectDomainDns({ data: { organizationId: organizationId!, domainId: view.domain.id } }),
    onSuccess: onView,
  })

  if (!view.automation) return null
  if (view.automation.state === 'needsToken') return <ConnectCloudflare view={view} onView={onView} />

  if (view.automation.state === 'needsOwnership') {
    return (
      <Alert>
        <Wand2 />
        <AlertTitle>{t('domains.automatic.title')}</AlertTitle>
        <AlertDescription>{t('domains.automatic.needsOwnership')}</AlertDescription>
      </Alert>
    )
  }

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
                  {' → '}{record.priority !== undefined ? `${record.priority} ` : ''}{record.content}
                </span>
              </li>
            )
          })}
        </ul>
        <label className="flex items-start gap-2 text-sm">
          <Checkbox checked={confirmed} onCheckedChange={(value) => setConfirmed(value === true)} className="mt-0.5" />
          <span>{t('domains.review.confirm')}</span>
        </label>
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
          <p className="text-sm font-semibold">{t('domains.automatic.title')}</p>
          <p className="text-xs text-muted-foreground leading-relaxed">{t('domains.automatic.description', { domain })}</p>
        </div>
      </div>
      <Button className="w-full" onClick={() => run.mutate({})} disabled={run.isPending}>
        {run.isPending ? <Loader2 className="size-4 animate-spin" /> : <Wand2 className="size-4" />}
        <span>{run.isPending ? t('domains.automatic.working') : t('domains.automatic.button')}</span>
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

function ConnectCloudflare({ view, onView }: { view: DomainSetupView; onView: (view: DomainSetupView) => void }) {
  const { t } = useTranslation()
  const { organizationId } = useWorkspace()
  const domain = view.domain.name
  const [token, setToken] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const lastChecked = useRef('')

  const connect = useMutation({
    mutationFn: (apiToken: string) => connectDomainCloudflare({ data: { organizationId: organizationId!, domainId: view.domain.id, input: { apiToken } } }),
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

function RecordCard({ record, domain }: { record: SetupRecord; domain: string }) {
  const { t } = useTranslation()
  const driverName = useDriverName()
  const ok = record.state === 'ok'
  const provider = record.provider ? driverName(record.provider) : ''
  return (
    <div className={cn('rounded-xl border p-3.5 space-y-2.5', ok ? 'border-border/70 bg-muted/20' : 'border-border/80 bg-card')}>
      <div className="flex items-start gap-2.5">
        {ok ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" />
          : record.state === 'missing' ? <CircleDashed className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            : <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <p className="text-sm font-medium">{t(`domains.records.purpose.${record.purpose}`, { provider })}</p>
            {record.optional && <Badge variant="outline" className="text-[10px]">{t('domains.records.recommended')}</Badge>}
          </div>
          <p className={cn('text-xs', ok ? 'text-success' : 'text-muted-foreground')}>{t(`domains.records.state.${record.state}`)}</p>
        </div>
      </div>
      {!ok && (
        <div className="space-y-1.5 text-xs">
          <Field label={t('domains.records.fields.type')} value={record.type} copy={false} />
          <Field label={t('domains.records.fields.host')} value={record.host} hint={record.host !== record.name ? t('domains.records.fullName', { name: record.name }) : undefined} />
          {record.type === 'MX' && <Field label={t('domains.records.fields.priority')} value={String(record.priority ?? 10)} />}
          <Field label={t('domains.records.fields.value')} value={record.value} />
          {record.current.length > 0 && (
            <div className="rounded-lg bg-warning-soft/50 px-2.5 py-2 text-warning-soft-foreground">
              <p className="font-medium">{t('domains.records.currentValues')}</p>
              <ul className="mt-0.5 space-y-0.5 font-mono break-all">
                {record.current.map((value) => <li key={value}>{value}</li>)}
              </ul>
            </div>
          )}
        </div>
      )}
      {ok && <p className="truncate font-mono text-2xs text-muted-foreground" title={`${record.type} ${record.name} ${record.value}`}>{record.type} · {record.host === '@' ? domain : record.host}</p>}
    </div>
  )
}

function Field({ label, value, hint, copy = true }: { label: string; value: string; hint?: string; copy?: boolean }) {
  return (
    <div className="grid grid-cols-[4.5rem_1fr] items-start gap-2">
      <span className="pt-1 text-muted-foreground">{label}</span>
      <div className="min-w-0 space-y-0.5">
        <div className="flex items-center gap-1.5 min-w-0">
          <code className="min-w-0 flex-1 break-all rounded-md bg-muted/50 px-2 py-1 font-mono ring-1 ring-border/60">{value}</code>
          {copy && <CopyButton value={value} size="icon-sm" variant="ghost" />}
        </div>
        {hint && <p className="text-2xs text-muted-foreground break-all">{hint}</p>}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Extra records the user tracks themselves
// ---------------------------------------------------------------------------

type CustomInput =
  | { type: 'MX'; name: string; content: string; priority: number }
  | { type: 'TXT'; name: string; content: string }
  | { type: 'CNAME'; name: string; content: string }

function CustomRecords({ domainId, domain }: { domainId: string; domain: string }) {
  const { t } = useTranslation()
  const { organizationId } = useWorkspace()
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [type, setType] = useState<'MX' | 'TXT' | 'CNAME'>('TXT')
  const [host, setHost] = useState('')
  const [value, setValue] = useState('')
  const [priority, setPriority] = useState('10')

  const detail = useQuery({
    queryKey: ['domain-detail', organizationId, domainId],
    enabled: open && Boolean(organizationId),
    queryFn: () => getDomain({ data: { organizationId: organizationId!, domainId } }),
  })
  const custom = (detail.data?.dnsRecords ?? []).filter((record) =>
    record.details.source !== 'setup' && !(record.type === 'TXT' && record.name === `_openagentinbox.${domain}`)
    && (record.type === 'MX' || record.type === 'TXT' || record.type === 'CNAME'))
  const asInput = (record: (typeof custom)[number]): CustomInput => record.type === 'MX'
    ? { type: 'MX', name: record.name, content: record.value, priority: record.details.priority ?? 10 }
    : { type: record.type as 'TXT' | 'CNAME', name: record.name, content: record.value }

  const save = useMutation({
    mutationFn: (records: CustomInput[]) => updateDomain({ data: { organizationId: organizationId!, domainId, changes: { dnsRecords: records } } }),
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
