import type { MailProviderDriver } from '@openagentinbox/shared'
import type { SetupStepResult } from '@openagentinbox/core'
import { Link } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ArrowRight,
  Check,
  CheckCircle2,
  Globe,
  Loader2,
  MailPlus,
  XCircle,
} from 'lucide-react'
import { useContext, useId, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { ProviderBrandIcon } from '@/components/brand-icons'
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
import { cn } from '@/lib/utils'
import { WorkspaceContext, useWorkspace } from '@/lib/workspace'
import {
  getProviderSetupEnvironment,
  inspectAwsAccount,
  runAwsSetup,
  runCloudflareSetup,
} from '@/server/providers.functions'
import { systemSettingsQuery } from '@/lib/system-settings'
import { updateSystemSettings } from '@/server/system-settings.functions'

export function errorText(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback
}

export function useSetupEnvironment(organizationId?: string | null) {
  const workspace = useContext(WorkspaceContext)
  const id = organizationId ?? workspace?.organizationId
  return useQuery({
    queryKey: ['provider-setup-environment', id],
    enabled: Boolean(id),
    queryFn: () => getProviderSetupEnvironment({ data: { organizationId: id! } }),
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

const stepLabels = {
  worker: 'domains.native.worker',
  events: 'providers.cap.deliveryEvents',
  storage: 'providerSetup.results.storage',
  subscription: 'providerSetup.results.subscription',
} as const

type DisplayStep = SetupStepResult | { id: SetupStepResult['id']; status: 'pending'; message?: string }

export function StepResults({ steps, region }: { steps: DisplayStep[]; region?: string }) {
  const { t } = useTranslation()
  function failureReason(step: SetupStepResult) {
    switch (step.problem) {
      case 'permission': return t('onboarding.connect.resendInstructions')
      case 'rateLimited': return t('settings.decisionErrors.rate_limited')
      case 'endpoint': return t('onboarding.connect.endpointRejected')
      case 'invalidResponse': return t('onboarding.connect.invalidWebhook')
      case 'saveFailed': return t('onboarding.connect.webhookSaveFailed')
      case 'receivingUnavailable': return region ? t('providerSetup.ses.receiveUnavailable', { region }) : t('onboarding.connect.vendorError')
      default: return step.message?.trim() ? null : t('onboarding.connect.vendorError')
    }
  }
  return (
    <ul className="divide-y divide-border/70 rounded-xl border border-border/80">
      {steps.map((step, index) => {
        const Icon = step.status === 'done' ? CheckCircle2 : step.status === 'pending' ? Loader2 : XCircle
        const reason = step.status === 'failed' && failureReason(step)
        return (
          <li key={`${step.id}-${index}`} className="flex items-start gap-3 px-4 py-3">
            <Icon
              className={cn(
                'mt-0.5 size-4 shrink-0',
                step.status === 'done' && 'text-success',
                step.status === 'pending' && 'animate-spin text-muted-foreground',
                step.status === 'failed' && 'text-destructive',
              )}
            />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">
                {step.status === 'done' ? t(`providerSetup.results.steps.${step.id}`) : t(stepLabels[step.id])}
              </p>
              {reason && <p className="mt-0.5 text-xs text-destructive break-words">{reason}</p>}
              {step.message?.trim() && <p className="mt-0.5 text-xs text-muted-foreground break-words">{step.message}</p>}
            </div>
            <span className="text-2xs text-muted-foreground shrink-0">
              {step.status === 'pending' ? t('common.pending') : t(`providerSetup.results.${step.status}`)}
            </span>
          </li>
        )
      })}
    </ul>
  )
}

/** Blocks vendor setup until the server has an address the internet can reach, and lets admins fix it in place. */
function PublicAddressGate({ children }: { children: ReactNode }) {
  const { t } = useTranslation()
  const environment = useSetupEnvironment()

  if (environment.isLoading) {
    return (
      <div className="flex items-center gap-2 py-8 justify-center text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        <span>{t('providerSetup.checking')}</span>
      </div>
    )
  }
  if (!environment.data) return <p role="alert">{errorText(environment.error, t('common.unexpectedError'))}</p>
  const env = environment.data
  if (!env.publicOriginProblem) return <>{children}</>
  return <PublicAddressWarning problem={env.publicOriginProblem} origin={env.publicOrigin} />
}

export function PublicAddressWarning({ problem, origin, isPlatformAdmin }: {
  problem: 'notHttps' | 'notPublic'
  origin: string
  isPlatformAdmin?: boolean
}) {
  const { t } = useTranslation()
  const workspace = useContext(WorkspaceContext)
  const canConfigure = isPlatformAdmin ?? workspace?.isPlatformAdmin

  return (
    <div className="space-y-4">
      <Alert variant="warning">
        <Globe />
        <AlertTitle>{t('providerSetup.publicAddress.title')}</AlertTitle>
        <AlertDescription>
          {problem === 'notHttps'
            ? t('providerSetup.publicAddress.notHttps', { origin })
            : t('providerSetup.publicAddress.notPublic', { origin })}
        </AlertDescription>
      </Alert>
      {canConfigure ? (
        <PublicAddressSetting required />
      ) : (
        <p className="text-xs text-muted-foreground">{t('providerSetup.publicAddress.askAdmin')}</p>
      )}
    </div>
  )
}

/** Settings row for the public address vendors use to deliver mail and events. */
export function PublicAddressSetting({ required = false }: { required?: boolean } = {}) {
  const { t } = useTranslation()
  const id = useId()
  const queryClient = useQueryClient()
  const settings = useQuery(systemSettingsQuery)
  const [value, setValue] = useState<string | null>(null)
  const current = settings.data?.publicUrl ?? ''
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
        if (!required || draft.trim()) save.mutate(draft)
      }}
    >
      {required && <Label htmlFor={id}>{t('providerSetup.publicAddress.label')}</Label>}
      <div className="flex flex-col gap-2 sm:flex-row">
        <Input
          id={required ? id : 'public-address'}
          aria-describedby={required ? undefined : "public-address-description"}
          required={required}
          value={draft}
          onChange={(event) => setValue(event.target.value)}
          placeholder={t('providerSetup.publicAddress.placeholder')}
          inputMode="url"
        />
        <Button type="submit" variant="outline" loading={save.isPending} disabled={draft === current || (required && !draft.trim())}>
          <span>{t('providerSetup.publicAddress.save')}</span>
        </Button>
      </div>
      {save.isSuccess && value === null && <p className="text-xs text-success">{t('providerSetup.publicAddress.saved')}</p>}
      {save.isError && <p className="text-xs text-destructive">{errorText(save.error, t('common.unexpectedError'))}</p>}
    </form>
  )
}

// ---------------------------------------------------------------------------
// Chooser
// ---------------------------------------------------------------------------

export function ProviderChooserGrid({ onChoose, disabled }: {
  onChoose: (choice: MailProviderDriver) => void
  disabled?: boolean
}) {
  const { t } = useTranslation()
  const options: { id: MailProviderDriver; automatic?: boolean; recommended?: boolean }[] = [
    { id: 'cloudflare', automatic: true, recommended: true },
    { id: 'resend' },
    { id: 'ses', automatic: true },
  ]
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          onClick={() => onChoose(option.id)}
          disabled={disabled}
          className="group flex flex-col items-start gap-3 disabled:opacity-50 rounded-2xl border border-border/80 bg-card p-4 text-left transition-colors hover:border-primary/40 hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer"
        >
          <div className="flex w-full items-start justify-between gap-2">
            <ProviderBrandIcon driver={option.id} size="lg" />
            <div className="flex flex-wrap justify-end gap-1">
              {option.recommended && <Badge>{t('providerSetup.recommended')}</Badge>}
              {option.automatic && <Badge variant="success">{t('providerSetup.automatic')}</Badge>}
            </div>
          </div>
          <div className="space-y-1">
            <p className="text-sm font-semibold">{t(`providerSetup.options.${option.id}.title`)}</p>
            <p className="text-xs text-muted-foreground leading-relaxed">{t(`providerSetup.options.${option.id}.description`)}</p>
          </div>
          <div className="mt-auto flex w-full justify-end text-2xs text-muted-foreground">
            <ArrowRight className="size-3.5 transition-transform group-hover:translate-x-0.5 group-hover:text-primary" />
          </div>
        </button>
      ))}
    </div>
  )
}

export function ProviderChooserDialog({
  open, onOpenChange, onChoose,
}: { open: boolean; onOpenChange: (open: boolean) => void; onChoose: (choice: MailProviderDriver) => void }) {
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

type AutomaticDriver = Exclude<MailProviderDriver, 'resend'>

export function AccountSetupDialog({ provider, onClose, onFinished }: {
  provider: { id: string; driver: AutomaticDriver; region?: string }
  onClose: () => void
  onFinished: () => void
}) {
  const { t } = useTranslation()
  const { organizationId } = useWorkspace()
  const { id: connectionId, driver, region = '' } = provider
  const [sending, setSending] = useState(true)
  const [receiving, setReceiving] = useState(true)
  const account = useQuery({
    queryKey: ['ses-setup-account', organizationId, connectionId],
    enabled: driver === 'ses',
    queryFn: () => inspectAwsAccount({ data: { organizationId: organizationId!, input: { connectionId } } }),
  })
  const inspected = account.data?.ok ? account.data : null
  const canReceive = Boolean(inspected?.receivingSupported)
  const run = useMutation({
    mutationFn: async () => driver === 'ses'
      ? runAwsSetup({ data: { organizationId: organizationId!, input: { connectionId, sending, receiving: receiving && canReceive } } })
      : runCloudflareSetup({ data: { organizationId: organizationId!, input: { connectionId } } }),
    onSuccess: onFinished,
  })
  const result = run.data
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !run.isPending) onClose() }}>
      <DialogContent padded={false} className="max-w-xl">
        <DialogHeader className="border-b px-6 py-4" icon={<ProviderBrandIcon driver={driver} />}>
          <DialogTitle>{t(`providerSetup.${driver}.title`)}</DialogTitle>
          <DialogDescription>{t(`providerSetup.options.${driver}.description`)}</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <PublicAddressGate>
            <div className="space-y-4">
              {!result && driver === 'cloudflare' && <p>{t('providerSetup.cloudflare.reviewWorker')}</p>}
              {!result && driver === 'ses' && (
                <>
                  {account.isPending && <p>{t('providerSetup.checking')}</p>}
                  {account.isError && <p role="alert">{errorText(account.error, t('common.unexpectedError'))}</p>}
                  {account.data && !account.data.ok && (
                    <p role="alert">{account.data.problem === 'vendor' ? account.data.message
                      : t(`providerSetup.ses.${account.data.problem}`)}</p>
                  )}
                  {inspected && (
                    <>
                      {!inspected.productionAccess && <Alert variant="info"><AlertDescription>{t('providerSetup.ses.sandbox')}</AlertDescription></Alert>}
                      {!inspected.sendingEnabled && <Alert variant="warning"><AlertDescription>{t('providerSetup.ses.sendingDisabled', { region })}</AlertDescription></Alert>}
                      <label className="flex items-center gap-2">
                        <Checkbox checked={canReceive && receiving} disabled={!canReceive} onCheckedChange={(v) => setReceiving(v === true)} />
                        {t('providerSetup.ses.receiveLabel')}
                      </label>
                      <p className="text-xs text-muted-foreground">{canReceive ? t('providerSetup.ses.receiveHint') : t('providerSetup.ses.receiveUnavailable', { region })}</p>
                      <label className="flex items-center gap-2">
                        <Checkbox checked={sending} onCheckedChange={(v) => setSending(v === true)} />
                        {t('providerSetup.ses.sendLabel')}
                      </label>
                      <p className="text-xs text-muted-foreground">{t('providerSetup.ses.sendHint')}</p>
                    </>
                  )}
                </>
              )}
              {result && (
                <>
                  <Alert variant={result.status === 'completed' ? 'success' : 'warning'}>
                    <AlertTitle>{t(result.status === 'completed' ? 'providerSetup.results.successTitle' : 'providerSetup.results.partialTitle')}</AlertTitle>
                    {result.status === 'partial' && <AlertDescription>{t('providerSetup.results.partialHint')}</AlertDescription>}
                  </Alert>
                  <StepResults steps={result.steps} />
                </>
              )}
              {run.isError && <p role="alert">{errorText(run.error, t('common.unexpectedError'))}</p>}
              {result?.status !== 'completed' && (
                <Button size="sm" loading={run.isPending} disabled={(driver === 'ses' && (!inspected || (!sending && !(canReceive && receiving))))} onClick={() => run.mutate()}>
                  {t(result ? 'providerSetup.retry' : driver === 'ses' ? 'providerSetup.ses.start' : 'providerSetup.cloudflare.start')}
                </Button>
              )}
            </div>
          </PublicAddressGate>
        </DialogBody>
        <DialogFooter>
          <Button size="sm" variant="outline" onClick={onClose} disabled={run.isPending}>
            {t(result ? 'providerSetup.done' : 'common.cancel')}
          </Button>
          {result?.status === 'completed' && (
            <Button size="sm" asChild><Link to="/domains">{t('providers.addDomain')}</Link></Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
