import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  CircleDashed,
  ExternalLink,
  Globe,
  KeyRound,
  Loader2,
  MailPlus,
  RefreshCw,
  Server,
  XCircle,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { ProviderBrandIcon } from '@/components/brand-icons'
import { CopyButton } from '@/components/copy-button'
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
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'
import { useWorkspace } from '@/lib/workspace'
import {
  checkMxRecord,
  getAwsDomain,
  getProviderSetupEnvironment,
  inspectAwsAccount,
  listCloudflareZones,
  planCloudflareSetup,
  runAwsSetup,
  runCloudflareSetup,
} from '@/server/providers.functions'
import { systemSettingsQuery } from '@/lib/system-settings'
import { updateSystemSettings } from '@/server/system-settings.functions'

export type SetupChoice = 'cloudflare' | 'ses' | 'resend' | 'mailServer'
type StepResult = { id: string; status: 'done' | 'warning' | 'failed' | 'skipped'; message?: string }
type DnsHint = { type: string; name: string; value: string; priority?: number }

const STEP_IDS = ['connection', 'worker', 'routing', 'rule', 'sending', 'events', 'storage', 'subscription', 'receiptRule'] as const
type StepId = (typeof STEP_IDS)[number]

export function errorText(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback
}

function useSetupEnvironment(enabled: boolean) {
  const { organizationId } = useWorkspace()
  return useQuery({
    queryKey: ['provider-setup-environment', organizationId],
    enabled: enabled && Boolean(organizationId),
    queryFn: () => getProviderSetupEnvironment({ data: { organizationId: organizationId! } }),
  })
}

// ---------------------------------------------------------------------------
// Shared building blocks
// ---------------------------------------------------------------------------

export function Stepper({ labels, current }: { labels: string[]; current: number }) {
  const { t } = useTranslation()
  return (
    <div className="space-y-2">
      <p className="text-2xs font-medium text-muted-foreground sm:hidden">
        {t('providerSetup.stepLabel', { current: current + 1, total: labels.length })} · {labels[current]}
      </p>
      <ol className="hidden sm:flex items-center gap-2" aria-label={t('providerSetup.stepLabel', { current: current + 1, total: labels.length })}>
        {labels.map((label, index) => (
          <li key={label} className="flex items-center gap-2 min-w-0" aria-current={index === current ? 'step' : undefined}>
            <span
              className={cn(
                'inline-flex size-5 shrink-0 items-center justify-center rounded-full text-2xs font-semibold',
                index < current && 'bg-primary text-primary-foreground',
                index === current && 'bg-primary/15 text-primary ring-1 ring-primary/40',
                index > current && 'bg-muted text-muted-foreground',
              )}
            >
              {index < current ? <Check className="size-3" /> : index + 1}
            </span>
            <span className={cn('text-xs truncate', index === current ? 'font-semibold text-foreground' : 'text-muted-foreground')}>
              {label}
            </span>
            {index < labels.length - 1 && <span className="h-px w-5 bg-border shrink-0" aria-hidden="true" />}
          </li>
        ))}
      </ol>
    </div>
  )
}

export function NumberedStep({ n, children }: { n: number; children: ReactNode }) {
  return (
    <div className="flex gap-3">
      <span className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/12 text-2xs font-semibold text-primary">
        {n}
      </span>
      <div className="min-w-0 flex-1 space-y-2 text-sm leading-relaxed">{children}</div>
    </div>
  )
}

function StepResults({ steps }: { steps: StepResult[] }) {
  const { t } = useTranslation()
  return (
    <ul className="divide-y divide-border/70 rounded-xl border border-border/80">
      {steps.map((step, index) => {
        const id = (STEP_IDS as readonly string[]).includes(step.id) ? (step.id as StepId) : null
        const Icon = step.status === 'done' ? CheckCircle2 : step.status === 'failed' ? XCircle : step.status === 'warning' ? AlertTriangle : CircleDashed
        return (
          <li key={`${step.id}-${index}`} className="flex items-start gap-3 px-4 py-3">
            <Icon
              className={cn(
                'mt-0.5 size-4 shrink-0',
                step.status === 'done' && 'text-success',
                step.status === 'failed' && 'text-destructive',
                step.status === 'warning' && 'text-warning',
                step.status === 'skipped' && 'text-muted-foreground',
              )}
            />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">{id ? t(`providerSetup.results.steps.${id}`) : step.id}</p>
              {step.message && <p className="mt-0.5 text-xs text-muted-foreground break-words">{step.message}</p>}
            </div>
            <span className="text-2xs text-muted-foreground shrink-0">{t(`providerSetup.results.${step.status}`)}</span>
          </li>
        )
      })}
    </ul>
  )
}

function DnsRecords({ records }: { records: DnsHint[] }) {
  const { t } = useTranslation()
  return (
    <div className="space-y-2">
      {records.map((record) => (
        <div key={`${record.type}-${record.name}-${record.value}`} className="rounded-xl border border-border/80 bg-muted/25 p-3 space-y-2 text-xs">
          <div className="flex items-center gap-2">
            <Badge variant="outline" className="font-mono">{record.type}</Badge>
            {record.priority !== undefined && (
              <span className="text-muted-foreground">{t('providerSetup.dns.priority')}: <span className="font-mono text-foreground">{record.priority}</span></span>
            )}
          </div>
          <CopyRow label={t('providerSetup.dns.name')} value={record.name} />
          <CopyRow label={t('providerSetup.dns.value')} value={record.value} />
        </div>
      ))}
    </div>
  )
}

export function CopyRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center gap-2 min-w-0">
      <span className="w-14 shrink-0 text-muted-foreground">{label}</span>
      <code className="min-w-0 flex-1 truncate rounded-md bg-card px-2 py-1 font-mono ring-1 ring-border/70" title={value}>{value}</code>
      <CopyButton value={value} size="icon-sm" variant="ghost" />
    </div>
  )
}

export function OptionCard({
  selected, onSelect, title, hint, disabled,
}: { selected: boolean; onSelect: () => void; title: string; hint: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onSelect}
      aria-pressed={selected}
      className={cn(
        'flex w-full items-start gap-3 rounded-xl border p-3.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50',
        selected ? 'border-primary/50 bg-accent/60' : 'border-border/80 hover:bg-muted/60 cursor-pointer',
      )}
    >
      <span className={cn('mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-full border', selected ? 'border-primary bg-primary text-primary-foreground' : 'border-input')}>
        {selected && <Check className="size-2.5" />}
      </span>
      <span className="min-w-0">
        <span className="block text-sm font-medium">{title}</span>
        <span className="mt-0.5 block text-xs text-muted-foreground leading-relaxed">{hint}</span>
      </span>
    </button>
  )
}

function DefaultSwitch({ checked, onChange }: { checked: boolean; onChange: (value: boolean) => void }) {
  const { t } = useTranslation()
  return (
    <div className="flex items-center justify-between gap-3 rounded-xl border border-border/80 bg-muted/25 px-4 py-3">
      <div className="space-y-0.5">
        <Label htmlFor="setup-make-default" className="text-sm font-medium">{t('providerSetup.makeDefault.label')}</Label>
        <p className="text-xs text-muted-foreground">{t('providerSetup.makeDefault.hint')}</p>
      </div>
      <Switch id="setup-make-default" checked={checked} onCheckedChange={onChange} />
    </div>
  )
}

/** Blocks vendor setup until the server has an address the internet can reach, and lets admins fix it in place. */
export function PublicAddressGate({ children }: { children: ReactNode }) {
  const { t } = useTranslation()
  const { isPlatformAdmin } = useWorkspace()
  const queryClient = useQueryClient()
  const environment = useSetupEnvironment(true)
  const [value, setValue] = useState('')
  const save = useMutation({
    mutationFn: (publicUrl: string) => updateSystemSettings({ data: { publicUrl } }),
    onSuccess: (next) => {
      queryClient.setQueryData(systemSettingsQuery.queryKey, next)
      return queryClient.invalidateQueries({ queryKey: ['provider-setup-environment'] })
    },
  })

  if (environment.isLoading) {
    return (
      <div className="flex items-center gap-2 py-8 justify-center text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        <span>{t('providerSetup.checking')}</span>
      </div>
    )
  }
  const env = environment.data
  if (!env?.publicOriginProblem) return <>{children}</>

  return (
    <div className="space-y-4">
      <Alert variant="warning">
        <Globe />
        <AlertTitle>{t('providerSetup.publicAddress.title')}</AlertTitle>
        <AlertDescription>
          {env.publicOriginProblem === 'notHttps'
            ? t('providerSetup.publicAddress.notHttps', { origin: env.publicOrigin })
            : t('providerSetup.publicAddress.notPublic', { origin: env.publicOrigin })}
        </AlertDescription>
      </Alert>
      {isPlatformAdmin ? (
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault()
            save.mutate(value)
          }}
        >
          <Label htmlFor="setup-public-url">{t('providerSetup.publicAddress.label')}</Label>
          <div className="flex gap-2">
            <Input
              id="setup-public-url"
              value={value}
              onChange={(event) => setValue(event.target.value)}
              placeholder={t('providerSetup.publicAddress.placeholder')}
              inputMode="url"
              autoFocus
            />
            <Button type="submit" disabled={!value.trim() || save.isPending}>
              {save.isPending ? <Loader2 className="size-3.5 animate-spin" /> : null}
              <span>{t('providerSetup.publicAddress.save')}</span>
            </Button>
          </div>
          {save.isError && <p className="text-xs text-destructive">{errorText(save.error, t('common.unexpectedError'))}</p>}
        </form>
      ) : (
        <p className="text-xs text-muted-foreground">{t('providerSetup.publicAddress.askAdmin')}</p>
      )}
    </div>
  )
}

/** Settings row for the public address vendors use to deliver mail and events. */
export function PublicAddressSetting() {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const settings = useQuery(systemSettingsQuery)
  const [value, setValue] = useState<string | null>(null)
  const current = settings.data?.publicUrl ?? ''
  const locked = settings.data?.publicUrlLocked ?? false
  const draft = value ?? current
  const save = useMutation({
    mutationFn: (publicUrl: string) => updateSystemSettings({ data: { publicUrl: publicUrl.trim() || null } }),
    onSuccess: (next) => {
      queryClient.setQueryData(systemSettingsQuery.queryKey, next)
      void queryClient.invalidateQueries({ queryKey: ['provider-setup-environment'] })
      void queryClient.invalidateQueries({ queryKey: ['providers'] })
      setValue(null)
    },
  })
  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault()
        save.mutate(draft)
      }}
    >
      <div className="flex flex-col gap-2 sm:flex-row">
        <Input
          id="public-address"
          aria-describedby="public-address-description"
          value={draft}
          disabled={locked}
          onChange={(event) => setValue(event.target.value)}
          placeholder={t('providerSetup.publicAddress.placeholder')}
          inputMode="url"
        />
        {!locked && (
          <Button type="submit" variant="outline" disabled={save.isPending || draft === current}>
            {save.isPending ? <Loader2 className="size-3.5 animate-spin" /> : null}
            <span>{t('providerSetup.publicAddress.save')}</span>
          </Button>
        )}
      </div>
      {locked && <p className="text-xs text-muted-foreground">{t('providerSetup.publicAddress.locked')}</p>}
      {save.isSuccess && value === null && <p className="text-xs text-success">{t('providerSetup.publicAddress.saved')}</p>}
      {save.isError && <p className="text-xs text-destructive">{errorText(save.error, t('common.unexpectedError'))}</p>}
    </form>
  )
}

// ---------------------------------------------------------------------------
// Chooser
// ---------------------------------------------------------------------------

export function ProviderChooserGrid({ onChoose }: { onChoose: (choice: SetupChoice) => void }) {
  const { t } = useTranslation()
  const options: { id: SetupChoice; icon: ReactNode; send: boolean; receive: boolean; automatic: boolean; recommended?: boolean }[] = [
    { id: 'cloudflare', icon: <ProviderBrandIcon driver="cloudflare" size="lg" />, send: true, receive: true, automatic: true, recommended: true },
    { id: 'ses', icon: <ProviderBrandIcon driver="ses" size="lg" />, send: true, receive: true, automatic: true },
    { id: 'resend', icon: <ProviderBrandIcon driver="resend" size="lg" />, send: true, receive: true, automatic: false },
    { id: 'mailServer', icon: <div className="inline-flex size-11 items-center justify-center rounded-2xl bg-card ring-1 ring-inset ring-border text-muted-foreground"><Server className="size-5" /></div>, send: true, receive: true, automatic: false },
  ]
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          onClick={() => onChoose(option.id)}
          className="group flex flex-col items-start gap-3 rounded-2xl border border-border/80 bg-card p-4 text-left transition-colors hover:border-primary/40 hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer"
        >
          <div className="flex w-full items-start justify-between gap-2">
            {option.icon}
            <div className="flex flex-wrap justify-end gap-1">
              {option.recommended && <Badge>{t('providerSetup.recommended')}</Badge>}
              {option.automatic && <Badge variant="success">{t('providerSetup.automatic')}</Badge>}
            </div>
          </div>
          <div className="space-y-1">
            <p className="text-sm font-semibold">{t(`providerSetup.options.${option.id}.title`)}</p>
            <p className="text-xs text-muted-foreground leading-relaxed">{t(`providerSetup.options.${option.id}.description`)}</p>
          </div>
          <div className="mt-auto flex w-full items-center justify-between text-2xs text-muted-foreground">
            <span>{[option.send && t('providerSetup.canSend'), option.receive && t('providerSetup.canReceive')].filter(Boolean).join(' · ')}</span>
            <ArrowRight className="size-3.5 transition-transform group-hover:translate-x-0.5 group-hover:text-primary" />
          </div>
        </button>
      ))}
    </div>
  )
}

export function ProviderChooserDialog({
  open, onOpenChange, onChoose,
}: { open: boolean; onOpenChange: (open: boolean) => void; onChoose: (choice: SetupChoice) => void }) {
  const { t } = useTranslation()
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent padded={false} className="max-w-2xl">
        <DialogHeader className="border-b border-border/70 px-6 py-4" icon={<div className="inline-flex size-9 items-center justify-center rounded-xl bg-primary/12 text-primary"><MailPlus className="size-4.5" /></div>}>
          <DialogTitle>{t('providerSetup.chooserTitle')}</DialogTitle>
          <DialogDescription>{t('providerSetup.chooserDescription')}</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <ProviderChooserGrid onChoose={onChoose} />
        </DialogBody>
      </DialogContent>
    </Dialog>
  )
}

// ---------------------------------------------------------------------------
// Cloudflare
// ---------------------------------------------------------------------------

type CloudflareZone = { id: string; name: string; accountId: string; accountName: string }
type CloudflarePlan = Awaited<ReturnType<typeof planCloudflareSetup>>
type CloudflareRun = Awaited<ReturnType<typeof runCloudflareSetup>>

const PERMISSION_LABELS: Record<string, string> = {
  workersScripts: 'Workers Scripts · Edit',
  zone: 'Zone · Read',
  zoneSettings: 'Zone Settings · Edit',
  dns: 'DNS · Edit',
  emailRoutingRules: 'Email Routing Rules · Edit',
}

export function CloudflareSetupDialog({
  open, onOpenChange, connectionId, onFinished, domain,
}: { open: boolean; onOpenChange: (open: boolean) => void; connectionId?: string; onFinished: () => void; /** Preselects this domain's zone. */ domain?: string }) {
  const { t } = useTranslation()
  const { organizationId } = useWorkspace()
  const environment = useSetupEnvironment(open)
  const [step, setStep] = useState(0)
  const [token, setToken] = useState('')
  const [zones, setZones] = useState<CloudflareZone[] | null>(null)
  const [tokenProblem, setTokenProblem] = useState<string | null>(null)
  const [zoneId, setZoneId] = useState<string | null>(null)
  const [routing, setRouting] = useState<'all' | 'addresses'>('all')
  const [enableSending, setEnableSending] = useState(false)
  const [makeDefault, setMakeDefault] = useState(true)
  const [confirmDns, setConfirmDns] = useState(false)
  const [confirmCatchAll, setConfirmCatchAll] = useState(false)
  const [plan, setPlan] = useState<CloudflarePlan | null>(null)
  const [planError, setPlanError] = useState<string | null>(null)
  const [result, setResult] = useState<Extract<CloudflareRun, { status: 'completed' | 'partial' }> | null>(null)
  // Set once a run has saved the connection, so later runs repair it instead of creating another one.
  const [savedConnectionId, setSavedConnectionId] = useState<string | undefined>(undefined)
  const lastChecked = useRef('')

  useEffect(() => {
    if (!open) return
    setStep(0); setToken(''); setZones(null); setTokenProblem(null); setZoneId(null); setRouting('all')
    setEnableSending(false); setMakeDefault(true); setConfirmDns(false); setConfirmCatchAll(false)
    setPlan(null); setPlanError(null); setResult(null); setSavedConnectionId(undefined); lastChecked.current = ''
  }, [open])

  const verify = useMutation({
    mutationFn: (apiToken: string) => listCloudflareZones({ data: { organizationId: organizationId!, input: { apiToken } } }),
    onSuccess: (data) => {
      if (!data.ok) {
        setZones(null)
        setTokenProblem(data.problem === 'invalidToken' ? t('providerSetup.cloudflare.invalidToken') : data.message ?? t('common.unexpectedError'))
        return
      }
      setTokenProblem(data.zones.length ? null : t('providerSetup.cloudflare.noZones'))
      setZones(data.zones)
      const preferred = domain
        ? data.zones.filter((candidate) => domain === candidate.name || domain.endsWith(`.${candidate.name}`)).sort((a, b) => b.name.length - a.name.length)[0]
        : undefined
      if (preferred) setZoneId(preferred.id)
      else if (data.zones.length === 1) setZoneId(data.zones[0]!.id)
    },
    onError: (error) => setTokenProblem(errorText(error, t('common.unexpectedError'))),
  })

  // Check the token as soon as it is pasted.
  useEffect(() => {
    const value = token.trim()
    if (value.length < 20 || value === lastChecked.current) return
    const timer = setTimeout(() => {
      lastChecked.current = value
      verify.mutate(value)
    }, 400)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token])

  const loadPlan = useMutation({
    mutationFn: () => planCloudflareSetup({ data: { organizationId: organizationId!, input: { apiToken: token.trim(), zoneId, connectionId: savedConnectionId ?? connectionId } } }),
    onSuccess: (data) => { setPlan(data); setPlanError(null) },
    onError: (error) => { setPlan(null); setPlanError(errorText(error, t('common.unexpectedError'))) },
  })

  const run = useMutation({
    mutationFn: (input: Record<string, unknown>) => runCloudflareSetup({ data: { organizationId: organizationId!, input } }),
    onSuccess: (data) => {
      if (data.status === 'completed' || data.status === 'partial') {
        setSavedConnectionId(data.connectionId)
        setResult(data)
        setStep(3)
        onFinished()
      } else {
        setPlan(data.plan ?? null)
        setStep(2)
      }
    },
  })

  const zone = zones?.find((candidate) => candidate.id === zoneId) ?? null
  const labels = [
    t('providerSetup.cloudflare.steps.token'),
    t('providerSetup.cloudflare.steps.domain'),
    t('providerSetup.cloudflare.steps.review'),
    t('providerSetup.cloudflare.steps.finish'),
  ]
  const needsDnsConfirm = Boolean(plan?.requiresDnsConfirmation)
  const needsCatchAllConfirm = Boolean(plan?.catchAllConflict && routing === 'all')
  const canStart = Boolean(plan && !plan.missingPermissions.length && (!needsDnsConfirm || confirmDns) && (!needsCatchAllConfirm || confirmCatchAll))
  const catchAllTarget = plan?.catchAll?.targets.join(', ') || plan?.catchAll?.action || ''

  function start() {
    run.mutate({
      apiToken: token.trim(), zoneId, connectionId: savedConnectionId ?? connectionId, routing, enableSending, makeDefault,
      confirmDnsChanges: confirmDns, replaceCatchAll: confirmCatchAll,
    })
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent padded={false} className="max-w-2xl">
        <div className="border-b border-border/70 px-6 py-4 space-y-3">
          <DialogHeader icon={<ProviderBrandIcon driver="cloudflare" size="md" />}>
            <DialogTitle>{t('providerSetup.cloudflare.title')}</DialogTitle>
            <DialogDescription>{t('providerSetup.cloudflare.tokenIntro')}</DialogDescription>
          </DialogHeader>
          <Stepper labels={labels} current={step} />
        </div>

        <DialogBody className="space-y-5">
          <PublicAddressGate>
            {step === 0 && (
              <div className="space-y-5">
                <p className="text-sm font-semibold">{t('providerSetup.cloudflare.tokenTitle')}</p>
                <NumberedStep n={1}>
                  <p>{t('providerSetup.cloudflare.createTokenStep')}</p>
                  <Button asChild size="sm">
                    <a href={environment.data?.cloudflareTokenUrl ?? 'https://dash.cloudflare.com/profile/api-tokens'} target="_blank" rel="noreferrer">
                      <KeyRound className="size-3.5" />
                      <span>{t('providerSetup.cloudflare.createTokenButton')}</span>
                      <ExternalLink className="size-3.5 opacity-70" />
                    </a>
                  </Button>
                </NumberedStep>
                <NumberedStep n={2}>
                  <p>{t('providerSetup.cloudflare.addPermissionStep')}</p>
                  <div className="inline-flex items-center gap-2 rounded-lg border border-primary/30 bg-accent/50 px-3 py-1.5 text-xs font-medium">
                    <span className="text-muted-foreground">Zone ·</span>
                    <span>{PERMISSION_LABELS.emailRoutingRules}</span>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {t('providerSetup.cloudflare.sendingPermission', { permission: 'Account · Email Sending · Edit' })}
                  </p>
                </NumberedStep>
                <NumberedStep n={3}>
                  <p>{t('providerSetup.cloudflare.pasteStep')}</p>
                  <div className="space-y-1.5">
                    <Label htmlFor="cf-token" className="sr-only">{t('providerSetup.cloudflare.tokenLabel')}</Label>
                    <Input
                      id="cf-token"
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      value={token}
                      onChange={(event) => { setToken(event.target.value); setZones(null); setTokenProblem(null) }}
                      placeholder={t('providerSetup.cloudflare.tokenPlaceholder')}
                      className="font-mono"
                    />
                    {verify.isPending && (
                      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                        <Loader2 className="size-3.5 animate-spin" />
                        {t('providerSetup.cloudflare.verifying')}
                      </p>
                    )}
                    {!verify.isPending && zones && zones.length > 0 && (
                      <p className="flex items-center gap-1.5 text-xs text-success">
                        <CheckCircle2 className="size-3.5" />
                        {t('providerSetup.cloudflare.verified', { count: zones.length })}
                      </p>
                    )}
                    {!verify.isPending && tokenProblem && <p className="text-xs text-destructive">{tokenProblem}</p>}
                  </div>
                </NumberedStep>
              </div>
            )}

            {step === 1 && zones && (
              <div className="space-y-5">
                <div className="space-y-2">
                  <p className="text-sm font-semibold">{t('providerSetup.cloudflare.domainTitle')}</p>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {zones.map((candidate) => (
                      <OptionCard
                        key={candidate.id}
                        selected={zoneId === candidate.id}
                        onSelect={() => setZoneId(candidate.id)}
                        title={candidate.name}
                        hint={candidate.accountName}
                      />
                    ))}
                  </div>
                </div>
                {zone && (
                  <>
                    <div className="space-y-2">
                      <p className="text-sm font-semibold">{t('providerSetup.cloudflare.routingTitle')}</p>
                      <div className="grid gap-2 sm:grid-cols-2">
                        <OptionCard
                          selected={routing === 'all'}
                          onSelect={() => setRouting('all')}
                          title={t('providerSetup.cloudflare.routingAll')}
                          hint={t('providerSetup.cloudflare.routingAllHint', { domain: zone.name })}
                        />
                        <OptionCard
                          selected={routing === 'addresses'}
                          onSelect={() => setRouting('addresses')}
                          title={t('providerSetup.cloudflare.routingAddresses')}
                          hint={t('providerSetup.cloudflare.routingAddressesHint')}
                        />
                      </div>
                    </div>
                    <div className="flex items-center justify-between gap-3 rounded-xl border border-border/80 bg-muted/25 px-4 py-3">
                      <div className="space-y-0.5">
                        <Label htmlFor="cf-sending" className="text-sm font-medium">{t('providerSetup.cloudflare.sendingLabel')}</Label>
                        <p className="text-xs text-muted-foreground">{t('providerSetup.cloudflare.sendingHint')}</p>
                      </div>
                      <Switch id="cf-sending" checked={enableSending} onCheckedChange={setEnableSending} />
                    </div>
                    <DefaultSwitch checked={makeDefault} onChange={setMakeDefault} />
                  </>
                )}
              </div>
            )}

            {step === 2 && zone && (
              <div className="space-y-4">
                {loadPlan.isPending && (
                  <div className="flex items-center gap-2 py-6 justify-center text-sm text-muted-foreground">
                    <Loader2 className="size-4 animate-spin" />
                    <span>{t('providerSetup.checking')}</span>
                  </div>
                )}
                {planError && <Alert variant="destructive"><XCircle /><AlertDescription>{planError}</AlertDescription></Alert>}
                {plan && !loadPlan.isPending && (
                  <>
                    {plan.missingPermissions.length > 0 ? (
                      <Alert variant="destructive">
                        <KeyRound />
                        <AlertTitle>{t('providerSetup.cloudflare.missingTitle')}</AlertTitle>
                        <AlertDescription className="space-y-2">
                          <p>{t('providerSetup.cloudflare.missingBody')}</p>
                          <ul className="list-disc pl-4 font-medium">
                            {plan.missingPermissions.map((permission) => <li key={permission}>{PERMISSION_LABELS[permission] ?? permission}</li>)}
                          </ul>
                          <div className="flex flex-wrap gap-2 pt-1">
                            <Button size="sm" variant="outline" asChild>
                              <a href="https://dash.cloudflare.com/profile/api-tokens" target="_blank" rel="noreferrer">
                                <span>{t('providerSetup.cloudflare.editToken')}</span>
                                <ExternalLink className="size-3.5 opacity-70" />
                              </a>
                            </Button>
                            <Button size="sm" onClick={() => loadPlan.mutate()}>
                              <RefreshCw className="size-3.5" />
                              <span>{t('providerSetup.checkAgain')}</span>
                            </Button>
                          </div>
                        </AlertDescription>
                      </Alert>
                    ) : (
                      <>
                        <p className="text-sm font-semibold">{t('providerSetup.cloudflare.reviewTitle')}</p>
                        <ul className="space-y-2 text-sm">
                          {[
                            t('providerSetup.cloudflare.reviewWorker'),
                            plan.routingEnabled
                              ? t('providerSetup.cloudflare.reviewRoutingReady', { domain: zone.name })
                              : t('providerSetup.cloudflare.reviewRouting', { domain: zone.name }),
                            routing === 'all'
                              ? t('providerSetup.cloudflare.reviewRule', { domain: zone.name })
                              : t('providerSetup.cloudflare.reviewRuleAddresses', { domain: zone.name }),
                            ...(enableSending ? [t('providerSetup.cloudflare.reviewSending')] : []),
                          ].map((line) => (
                            <li key={line} className="flex items-start gap-2.5">
                              <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-primary" />
                              <span>{line}</span>
                            </li>
                          ))}
                        </ul>
                        {!plan.routingEnabled && plan.requiredRecords.length > 0 && (
                          <details className="group rounded-xl border border-border/80 px-4 py-3">
                            <summary className="flex cursor-pointer list-none items-center justify-between text-xs font-medium text-muted-foreground">
                              {t('providerSetup.cloudflare.recordsToAdd')}
                              <ChevronDown className="size-3.5 transition-transform group-open:rotate-180" />
                            </summary>
                            <div className="mt-3">
                              <DnsRecords records={plan.requiredRecords.map((record) => ({ type: record.type, name: record.name, value: record.content, priority: record.priority }))} />
                            </div>
                          </details>
                        )}
                        {plan.conflictingMx.length > 0 && (
                          <Alert variant="warning">
                            <AlertTriangle />
                            <AlertTitle>{t('providerSetup.cloudflare.mxConflictTitle', { domain: zone.name })}</AlertTitle>
                            <AlertDescription className="space-y-2">
                              <p>{t('providerSetup.cloudflare.mxConflictBody')}</p>
                              <ul className="font-mono text-2xs space-y-0.5">
                                {plan.conflictingMx.map((record) => <li key={record.id ?? record.content}>MX {record.priority ?? ''} {record.content}</li>)}
                              </ul>
                            </AlertDescription>
                          </Alert>
                        )}
                        {plan.spfUpdate && (
                          <Alert variant="info">
                            <Globe />
                            <AlertTitle>{t('providerSetup.cloudflare.spfTitle')}</AlertTitle>
                            <AlertDescription className="space-y-1.5">
                              <p>{t('providerSetup.cloudflare.spfBody')}</p>
                              <p className="font-mono text-2xs line-through opacity-70 break-all">{plan.spfUpdate.before.content}</p>
                              <p className="font-mono text-2xs break-all">{plan.spfUpdate.after}</p>
                            </AlertDescription>
                          </Alert>
                        )}
                        {needsDnsConfirm && (
                          <label className="flex items-center gap-2.5 text-sm cursor-pointer">
                            <Checkbox checked={confirmDns} onCheckedChange={(value) => setConfirmDns(value === true)} />
                            <span>{t('providerSetup.cloudflare.confirmReplace')}</span>
                          </label>
                        )}
                        {needsCatchAllConfirm && (
                          <Alert variant="warning">
                            <AlertTriangle />
                            <AlertTitle>{t('providerSetup.cloudflare.catchAllTitle')}</AlertTitle>
                            <AlertDescription className="space-y-2">
                              <p>{t('providerSetup.cloudflare.catchAllBody', { target: catchAllTarget })}</p>
                              <p>{t('providerSetup.cloudflare.catchAllHint')}</p>
                              <label className="flex items-center gap-2.5 cursor-pointer pt-1">
                                <Checkbox checked={confirmCatchAll} onCheckedChange={(value) => setConfirmCatchAll(value === true)} />
                                <span>{t('providerSetup.cloudflare.confirmReplace')}</span>
                              </label>
                            </AlertDescription>
                          </Alert>
                        )}
                      </>
                    )}
                  </>
                )}
                {run.isError && <Alert variant="destructive"><XCircle /><AlertDescription>{errorText(run.error, t('common.unexpectedError'))}</AlertDescription></Alert>}
              </div>
            )}

            {step === 3 && result && (
              <div className="space-y-4">
                {result.status === 'completed' ? (
                  <Alert variant="success">
                    <CheckCircle2 />
                    <AlertTitle>{t('providerSetup.results.successTitle')}</AlertTitle>
                    <AlertDescription>{t('providerSetup.cloudflare.successBody', { domain: result.domain })}</AlertDescription>
                  </Alert>
                ) : (
                  <Alert variant="warning">
                    <AlertTriangle />
                    <AlertTitle>{t('providerSetup.results.partialTitle')}</AlertTitle>
                    <AlertDescription>{t('providerSetup.results.partialHint')}</AlertDescription>
                  </Alert>
                )}
                <StepResults
                  steps={result.steps.map((item) => item.id === 'routing' && item.status === 'warning'
                    ? { ...item, message: t('providerSetup.cloudflare.routingStatus', { status: item.message ?? '' }) }
                    : item)}
                />
              </div>
            )}
          </PublicAddressGate>
        </DialogBody>

        <DialogFooter className="border-t border-border/70 bg-muted/35 px-6 py-3.5">
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            {step > 0 && step < 3 ? (
              <Button variant="ghost" size="sm" onClick={() => setStep(step - 1)} disabled={run.isPending}>
                {t('providerSetup.back')}
              </Button>
            ) : <span />}
            {step === 0 && (
              <Button size="sm" disabled={!zones?.length || environment.data?.publicOriginProblem != null} onClick={() => setStep(1)}>
                <span>{t('providerSetup.next')}</span>
                <ArrowRight className="size-3.5" />
              </Button>
            )}
            {step === 1 && (
              <Button size="sm" disabled={!zone} onClick={() => { setStep(2); setConfirmDns(false); setConfirmCatchAll(false); loadPlan.mutate() }}>
                <span>{t('providerSetup.next')}</span>
                <ArrowRight className="size-3.5" />
              </Button>
            )}
            {step === 2 && (
              <Button size="sm" disabled={!canStart || run.isPending || loadPlan.isPending} onClick={start}>
                {run.isPending ? <Loader2 className="size-3.5 animate-spin" /> : null}
                <span>{run.isPending ? t('providerSetup.working') : t('providerSetup.cloudflare.start')}</span>
              </Button>
            )}
            {step === 3 && result && (
              <div className="flex gap-2">
                {result.status !== 'completed' && (
                  <Button size="sm" variant="outline" disabled={run.isPending} onClick={() => run.mutate({
                      apiToken: token.trim(), zoneId, connectionId: result.connectionId, routing, makeDefault,
                      confirmDnsChanges: confirmDns, replaceCatchAll: confirmCatchAll,
                      // Only retry sending when it failed, so a working sender isn't added twice.
                      enableSending: result.steps.some((item) => item.id === 'sending' && item.status === 'failed'),
                    })}>
                    {run.isPending ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
                    <span>{t('providerSetup.retry')}</span>
                  </Button>
                )}
                <Button size="sm" onClick={() => onOpenChange(false)}>{t('providerSetup.done')}</Button>
              </div>
            )}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** One-click repair for a connection that guided setup already knows how to rebuild. */
export function useCloudflareRepair(onFinished: () => void) {
  const { organizationId } = useWorkspace()
  return useMutation({
    mutationFn: (connectionId: string) => runCloudflareSetup({ data: { organizationId: organizationId!, input: { connectionId, makeDefault: false } } }),
    onSuccess: onFinished,
  })
}

// ---------------------------------------------------------------------------
// Amazon SES
// ---------------------------------------------------------------------------

type AwsAccount = Extract<Awaited<ReturnType<typeof inspectAwsAccount>>, { ok: true }>
type AwsDomain = Awaited<ReturnType<typeof getAwsDomain>>
type AwsRun = Awaited<ReturnType<typeof runAwsSetup>>

export function SesSetupDialog({
  open, onOpenChange, onFinished, domain: presetDomain,
}: { open: boolean; onOpenChange: (open: boolean) => void; onFinished: () => void; /** Preselects or pre-fills this domain. */ domain?: string }) {
  const { t } = useTranslation()
  const { organizationId } = useWorkspace()
  const environment = useSetupEnvironment(open)
  const regions = environment.data?.sesReceivingRegions ?? ['us-east-1']
  const [step, setStep] = useState(0)
  const [region, setRegion] = useState('us-east-1')
  const [accessKeyId, setAccessKeyId] = useState('')
  const [secretAccessKey, setSecretAccessKey] = useState('')
  const [account, setAccount] = useState<AwsAccount | null>(null)
  const [accountProblem, setAccountProblem] = useState<string | null>(null)
  const [domain, setDomain] = useState<string | null>(null)
  const [newDomain, setNewDomain] = useState('')
  const [identity, setIdentity] = useState<AwsDomain | null>(null)
  const [sending, setSending] = useState(true)
  const [receiving, setReceiving] = useState(true)
  const [makeDefault, setMakeDefault] = useState(true)
  const [showPolicy, setShowPolicy] = useState(false)
  const [result, setResult] = useState<Extract<AwsRun, { status: 'completed' | 'partial' }> | null>(null)
  const [mxLive, setMxLive] = useState<boolean | null>(null)

  useEffect(() => {
    if (!open) return
    setStep(0); setAccount(null); setAccountProblem(null); setDomain(null); setNewDomain(''); setIdentity(null)
    setSending(true); setReceiving(true); setMakeDefault(true); setShowPolicy(false); setResult(null); setMxLive(null)
    setAccessKeyId(''); setSecretAccessKey('')
  }, [open])

  const credentials = useMemo(() => ({ region, accessKeyId: accessKeyId.trim(), secretAccessKey: secretAccessKey.trim() }), [region, accessKeyId, secretAccessKey])

  const connect = useMutation({
    mutationFn: () => inspectAwsAccount({ data: { organizationId: organizationId!, input: { credentials } } }),
    onSuccess: (data) => {
      if (!data.ok) {
        setAccount(null)
        setAccountProblem(data.problem === 'invalidKeys' ? t('providerSetup.ses.invalidKeys')
          : data.problem === 'accessDenied' ? t('providerSetup.ses.accessDenied') : data.message ?? t('common.unexpectedError'))
        if (data.problem === 'accessDenied') setShowPolicy(true)
        return
      }
      setAccountProblem(null)
      setAccount(data)
      setReceiving(data.receivingSupported)
      const verified = data.domains.filter((item) => item.verified)
      if (presetDomain && data.domains.some((item) => item.domain === presetDomain)) setDomain(presetDomain)
      else if (presetDomain) setNewDomain(presetDomain)
      else if (verified.length === 1) setDomain(verified[0]!.domain)
      setStep(1)
    },
    onError: (error) => setAccountProblem(errorText(error, t('common.unexpectedError'))),
  })

  const loadDomain = useMutation({
    mutationFn: (input: { domain: string; create: boolean }) => getAwsDomain({ data: { organizationId: organizationId!, input: { credentials, ...input } } }),
    onSuccess: (data) => {
      setIdentity(data)
      setDomain(data.domain)
      if (data.verified && account) {
        setAccount({ ...account, domains: [...account.domains.filter((item) => item.domain !== data.domain), { domain: data.domain, verified: true, status: data.status }] })
      }
    },
  })

  const run = useMutation({
    mutationFn: () => runAwsSetup({ data: { organizationId: organizationId!, input: { credentials, domain, sending, receiving, makeDefault } } }),
    onSuccess: (data) => {
      if (data.status === 'needsVerification') {
        setStep(1)
        loadDomain.mutate({ domain: data.domain, create: false })
        return
      }
      setResult(data)
      setMxLive(data.mxLive ?? null)
      setStep(3)
      onFinished()
    },
  })

  const mxCheck = useMutation({
    mutationFn: () => checkMxRecord({ data: { organizationId: organizationId!, input: { domain: result!.domain, expected: result!.mx!.value } } }),
    onSuccess: (data) => setMxLive(data.live),
  })

  const selected = account?.domains.find((item) => item.domain === domain) ?? null
  const domainVerified = Boolean(selected?.verified || (identity?.domain === domain && identity.verified))
  const labels = [
    t('providerSetup.ses.steps.keys'), t('providerSetup.ses.steps.domain'), t('providerSetup.ses.steps.options'), t('providerSetup.ses.steps.finish'),
  ]

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent padded={false} className="max-w-2xl">
        <div className="border-b border-border/70 px-6 py-4 space-y-3">
          <DialogHeader icon={<ProviderBrandIcon driver="ses" size="md" />}>
            <DialogTitle>{t('providerSetup.ses.title')}</DialogTitle>
            <DialogDescription>{t('providerSetup.ses.keysIntro')}</DialogDescription>
          </DialogHeader>
          <Stepper labels={labels} current={step} />
        </div>

        <DialogBody className="space-y-5">
          <PublicAddressGate>
            {step === 0 && (
              <form
                id="ses-connect"
                className="space-y-5"
                onSubmit={(event) => { event.preventDefault(); connect.mutate() }}
              >
                <p className="text-sm font-semibold">{t('providerSetup.ses.keysTitle')}</p>
                <NumberedStep n={1}>
                  <p>{t('providerSetup.ses.createKeyStep')}</p>
                  <div className="flex flex-wrap gap-2">
                    <Button asChild size="sm" variant="outline">
                      <a href="https://console.aws.amazon.com/iam/" target="_blank" rel="noreferrer">
                        <span>{t('providerSetup.ses.openIam')}</span>
                        <ExternalLink className="size-3.5 opacity-70" />
                      </a>
                    </Button>
                    <Button type="button" size="sm" variant="ghost" onClick={() => setShowPolicy(!showPolicy)} aria-expanded={showPolicy}>
                      <span>{t('providerSetup.ses.policyToggle')}</span>
                      <ChevronDown className={cn('size-3.5 transition-transform', showPolicy && 'rotate-180')} />
                    </Button>
                  </div>
                  {showPolicy && environment.data && (
                    <div className="space-y-2">
                      <p className="text-xs text-muted-foreground">{t('providerSetup.ses.policyHint')}</p>
                      <pre className="max-h-56 overflow-auto rounded-xl border code-surface p-3 text-2xs font-mono">{environment.data.sesPolicy}</pre>
                      <div className="flex justify-end"><CopyButton value={environment.data.sesPolicy} /></div>
                    </div>
                  )}
                </NumberedStep>
                <NumberedStep n={2}>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5 sm:col-span-2">
                      <Label htmlFor="ses-region">{t('providerSetup.ses.region')}</Label>
                      <Select value={region} onValueChange={setRegion}>
                        <SelectTrigger id="ses-region"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          {regions.map((code) => <SelectItem key={code} value={code}>{code}</SelectItem>)}
                        </SelectContent>
                      </Select>
                      <p className="text-xs text-muted-foreground">{t('providerSetup.ses.regionHint')}</p>
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="ses-key-id">{t('providerSetup.ses.accessKeyId')}</Label>
                      <Input id="ses-key-id" value={accessKeyId} onChange={(event) => setAccessKeyId(event.target.value)} autoComplete="off" spellCheck={false} className="font-mono" placeholder="AKIA…" />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="ses-secret">{t('providerSetup.ses.secretAccessKey')}</Label>
                      <Input id="ses-secret" type="password" value={secretAccessKey} onChange={(event) => setSecretAccessKey(event.target.value)} autoComplete="off" spellCheck={false} className="font-mono" />
                    </div>
                  </div>
                  {accountProblem && <p className="text-xs text-destructive">{accountProblem}</p>}
                </NumberedStep>
              </form>
            )}

            {step === 1 && account && (
              <div className="space-y-4">
                <p className="flex items-center gap-1.5 text-xs text-success"><CheckCircle2 className="size-3.5" />{t('providerSetup.ses.connected')}</p>
                {!account.productionAccess && <Alert variant="info"><AlertTriangle /><AlertDescription>{t('providerSetup.ses.sandbox')}</AlertDescription></Alert>}
                {!account.sendingEnabled && <Alert variant="warning"><AlertTriangle /><AlertDescription>{t('providerSetup.ses.sendingDisabled', { region })}</AlertDescription></Alert>}
                <p className="text-sm font-semibold">{t('providerSetup.ses.domainTitle')}</p>
                {account.domains.length === 0 ? (
                  <p className="text-xs text-muted-foreground">{t('providerSetup.ses.noDomains')}</p>
                ) : (
                  <div className="grid gap-2 sm:grid-cols-2">
                    {account.domains.map((item) => (
                      <OptionCard
                        key={item.domain}
                        selected={domain === item.domain}
                        onSelect={() => {
                          setDomain(item.domain)
                          setIdentity(null)
                          if (!item.verified) loadDomain.mutate({ domain: item.domain, create: false })
                        }}
                        title={item.domain}
                        hint={item.verified ? t('providerSetup.ses.verified') : t('providerSetup.ses.pending')}
                      />
                    ))}
                  </div>
                )}
                <form
                  className="space-y-1.5"
                  onSubmit={(event) => { event.preventDefault(); if (newDomain.trim()) loadDomain.mutate({ domain: newDomain.trim(), create: true }) }}
                >
                  <Label htmlFor="ses-new-domain">{t('providerSetup.ses.addDomain')}</Label>
                  <div className="flex gap-2">
                    <Input id="ses-new-domain" value={newDomain} onChange={(event) => setNewDomain(event.target.value)} placeholder={t('providerSetup.ses.addDomainPlaceholder')} />
                    <Button type="submit" variant="outline" disabled={!newDomain.trim() || loadDomain.isPending}>
                      {loadDomain.isPending ? <Loader2 className="size-3.5 animate-spin" /> : null}
                      <span>{t('providerSetup.ses.add')}</span>
                    </Button>
                  </div>
                  {loadDomain.isError && <p className="text-xs text-destructive">{errorText(loadDomain.error, t('common.unexpectedError'))}</p>}
                </form>
                {identity && identity.domain === domain && !identity.verified && (
                  <div className="space-y-3 rounded-xl border border-border/80 p-4">
                    <p className="text-sm font-semibold">{t('providerSetup.ses.dnsTitle')}</p>
                    <p className="text-xs text-muted-foreground">{t('providerSetup.ses.dnsBody', { domain: identity.domain })}</p>
                    <DnsRecords records={identity.records} />
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-xs text-muted-foreground">{t('providerSetup.ses.waitingVerification')}</p>
                      <Button size="sm" variant="outline" disabled={loadDomain.isPending} onClick={() => loadDomain.mutate({ domain: identity.domain, create: false })}>
                        {loadDomain.isPending ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
                        <span>{t('providerSetup.checkAgain')}</span>
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {step === 2 && account && domain && (
              <div className="space-y-4">
                <p className="text-sm font-semibold">{t('providerSetup.ses.optionsTitle')}</p>
                <label className="flex items-start gap-3 rounded-xl border border-border/80 p-3.5 cursor-pointer">
                  <Checkbox className="mt-0.5" checked={sending} onCheckedChange={(value) => setSending(value === true)} />
                  <span>
                    <span className="block text-sm font-medium">{t('providerSetup.ses.sendLabel')}</span>
                    <span className="block text-xs text-muted-foreground">{t('providerSetup.ses.sendHint')}</span>
                  </span>
                </label>
                <label className={cn('flex items-start gap-3 rounded-xl border border-border/80 p-3.5', account.receivingSupported ? 'cursor-pointer' : 'opacity-60')}>
                  <Checkbox className="mt-0.5" disabled={!account.receivingSupported} checked={receiving} onCheckedChange={(value) => setReceiving(value === true)} />
                  <span>
                    <span className="block text-sm font-medium">{t('providerSetup.ses.receiveLabel')}</span>
                    <span className="block text-xs text-muted-foreground">
                      {account.receivingSupported ? t('providerSetup.ses.receiveHint') : t('providerSetup.ses.receiveUnavailable', { region })}
                    </span>
                  </span>
                </label>
                <DefaultSwitch checked={makeDefault} onChange={setMakeDefault} />
                {run.isError && <Alert variant="destructive"><XCircle /><AlertDescription>{errorText(run.error, t('common.unexpectedError'))}</AlertDescription></Alert>}
              </div>
            )}

            {step === 3 && result && (
              <div className="space-y-4">
                {result.status === 'completed' ? (
                  <Alert variant="success">
                    <CheckCircle2 />
                    <AlertTitle>{t('providerSetup.results.successTitle')}</AlertTitle>
                    {result.outboundId && <AlertDescription>{t('providerSetup.ses.successBody', { domain: result.domain })}</AlertDescription>}
                  </Alert>
                ) : (
                  <Alert variant="warning">
                    <AlertTriangle />
                    <AlertTitle>{t('providerSetup.results.partialTitle')}</AlertTitle>
                    <AlertDescription>{t('providerSetup.results.partialHint')}</AlertDescription>
                  </Alert>
                )}
                <StepResults steps={result.steps} />
                {result.mx && (
                  <div className="space-y-3 rounded-xl border border-border/80 p-4">
                    <p className="text-sm font-semibold">{t('providerSetup.ses.mxTitle')}</p>
                    <p className="text-xs text-muted-foreground">{t('providerSetup.ses.mxBody')}</p>
                    <DnsRecords records={[result.mx]} />
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className={cn('flex items-center gap-1.5 text-xs', mxLive ? 'text-success' : 'text-muted-foreground')}>
                        {mxLive ? <CheckCircle2 className="size-3.5" /> : <CircleDashed className="size-3.5" />}
                        {mxLive ? t('providerSetup.ses.mxLive') : t('providerSetup.ses.mxPending')}
                      </p>
                      {!mxLive && (
                        <Button size="sm" variant="outline" disabled={mxCheck.isPending} onClick={() => mxCheck.mutate()}>
                          {mxCheck.isPending ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
                          <span>{t('providerSetup.checkAgain')}</span>
                        </Button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
          </PublicAddressGate>
        </DialogBody>

        <DialogFooter className="border-t border-border/70 bg-muted/35 px-6 py-3.5">
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            {step > 0 && step < 3 ? (
              <Button variant="ghost" size="sm" onClick={() => setStep(step - 1)} disabled={run.isPending}>{t('providerSetup.back')}</Button>
            ) : <span />}
            {step === 0 && (
              <Button
                type="submit"
                form="ses-connect"
                size="sm"
                disabled={!accessKeyId.trim() || !secretAccessKey.trim() || connect.isPending || environment.data?.publicOriginProblem != null}
              >
                {connect.isPending ? <Loader2 className="size-3.5 animate-spin" /> : null}
                <span>{t('providerSetup.ses.connect')}</span>
              </Button>
            )}
            {step === 1 && (
              <Button size="sm" disabled={!domain || !domainVerified} onClick={() => setStep(2)}>
                <span>{t('providerSetup.next')}</span>
                <ArrowRight className="size-3.5" />
              </Button>
            )}
            {step === 2 && (
              <Button size="sm" disabled={(!sending && !receiving) || run.isPending} onClick={() => run.mutate()}>
                {run.isPending ? <Loader2 className="size-3.5 animate-spin" /> : null}
                <span>{run.isPending ? t('providerSetup.working') : t('providerSetup.ses.start')}</span>
              </Button>
            )}
            {step === 3 && <Button size="sm" onClick={() => onOpenChange(false)}>{t('providerSetup.done')}</Button>}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
