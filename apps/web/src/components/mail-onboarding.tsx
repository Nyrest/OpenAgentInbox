import type { ConnectMailAccountInput, ConnectMailAccountResult, MailDomainDetection } from '@openagentinbox/core'
import type { CloudflarePermissionId, CloudflareTokenResult, sesReceivingRegions } from '@openagentinbox/providers'
import type { MailProviderDriver } from '@openagentinbox/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { CheckCircle2, ExternalLink, Globe, Loader2, Minus, XCircle } from 'lucide-react'
import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { ProviderBrandIcon } from '@/components/brand-icons'
import { PlusAddressingHint } from '@/components/plus-addressing-hint'
import { DeliveryFeedback } from '@/components/delivery-feedback'
import { CopyButton } from '@/components/copy-button'
import { cleanDomainName, RecordsStep, type DomainSetupView } from '@/components/domain-setup'
import { errorText, NumberedStep, PublicAddressWarning, Stepper, StepResults, useSetupEnvironment } from '@/components/provider-setup'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardFooter, CardHeader } from '@/components/ui/card'
import { DialogBody, DialogFooter } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { WorkspaceContext } from '@/lib/workspace'
import { rememberWorkspace, sessionQueryOptions } from '@/lib/queries/session'
import { checkDomainSetup, getDomain } from '@/server/domains.functions'
import { createInbox, listInboxes } from '@/server/inboxes.functions'
import { inboxesOptions, providersOptions } from '@/lib/queries/mail'
import { ProviderCreateForm } from '@/components/provider-create-form'
import { ProviderGuidePanel } from '@/components/provider-guide-panel'
import { checkCloudflareToken, connectMailAccount, detectMailDomain, getDeliveryTestStatus, startDeliveryTest, startMailDomain } from '@/server/onboarding.functions'

const drivers = ['cloudflare', 'resend', 'ses'] as const
const stepLabels = ['domain', 'plan', 'connect', 'dns', 'test'] as const
const selectedClass = 'border-primary/50 ring-1 ring-primary/30'
const mutedText = 'text-xs text-muted-foreground leading-relaxed'
const panelClass = 'rounded-xl border border-border/80 bg-card p-4'
const footerClass = 'flex flex-wrap justify-end gap-2 border-t border-border/70 py-3.5'
// Keep region choices aligned with the server without importing the AWS SDK into the browser.
const sesRegions = [
  'us-east-1', 'us-east-2', 'us-west-1', 'us-west-2', 'af-south-1', 'ap-south-1', 'ap-southeast-1', 'ap-southeast-2',
  'ap-southeast-3', 'ap-northeast-1', 'ap-northeast-2', 'ap-northeast-3', 'ca-central-1', 'eu-central-1', 'eu-west-1',
  'eu-west-2', 'eu-west-3', 'eu-south-1', 'eu-north-1', 'il-central-1', 'me-south-1', 'sa-east-1',
] as const satisfies typeof sesReceivingRegions

type Variant = 'page' | 'dialog'
type InitialDomain = string | { id: string; name?: string }
type Connection = Extract<ConnectMailAccountResult, { ok: true }>['connection']
type ConnectionRoles = ConnectMailAccountInput['roles']
type Inbox = Awaited<ReturnType<typeof listInboxes>>[number]

export function MailOnboardingFlow({
  organizationId, variant, initialDomain, onFinished, onCancel, onChanged,
}: {
  organizationId: string
  variant: Variant
  initialDomain?: InitialDomain
  onFinished: (view?: DomainSetupView) => void | Promise<void>
  onCancel?: () => void
  onChanged?: () => void
}) {
  const { t } = useTranslation()
  const workspace = useContext(WorkspaceContext)
  const navigate = useNavigate()
  const domainField = useId()
  const [step, setStep] = useState(0)
  const [domain, setDomain] = useState(typeof initialDomain === 'string' ? initialDomain : initialDomain?.name ?? '')
  const [detection, setDetection] = useState<MailDomainDetection | null>(null)
  const [useSubdomain, setUseSubdomain] = useState(false)
  const [prefix, setPrefix] = useState('agents')
  const [service, setService] = useState<MailProviderDriver>('resend')
  const [manualChoice, setManual] = useState(false)
  const manual = service !== 'cloudflare' && manualChoice
  const [accountId, setAccountId] = useState<string>()
  const [connected, setConnected] = useState<Connection | null>(null)
  const [view, setView] = useState<DomainSetupView | null>(null)
  const initialId = typeof initialDomain === 'object' ? initialDomain.id : undefined
  const initialName = typeof initialDomain === 'string' ? cleanDomainName(initialDomain) : undefined
  const bodyProps = { className: 'space-y-4' }
  const Body = variant === 'dialog' ? DialogBody : CardContent
  const Footer = variant === 'dialog' ? DialogFooter : CardFooter
  const footerStyle = cn(footerClass, variant === 'dialog' && 'px-6')
  const chosenDomain = detection && useSubdomain ? `${prefix}.${detection.domain}` : detection?.domain ?? ''
  const prefixValid = /^[a-z0-9-]{1,40}$/.test(prefix)
  const cleaned = cleanDomainName(domain)

  async function getLinkedView(domainId: string) {
    const data = { organizationId, domainId }
    const saved = await getDomain({ data })
    const linked = saved.receiveProviderId || saved.sendProviderId
    if (!linked) return { name: saved.name, view: null }
    const view = await checkDomainSetup({ data })
    onChanged?.()
    return { name: saved.name, view }
  }

  const resume = useQuery({
    queryKey: ['onboarding-domain', organizationId, initialId, initialName],
    enabled: Boolean(initialId || (initialName && initialName.length >= 3)),
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchOnMount: 'always',
    queryFn: async () => {
      const id = initialId ?? (await detectMailDomain({ data: { organizationId, domain: initialName! } })).existingDomainId
      return id ? getLinkedView(id) : { name: initialName!, view: null }
    },
  })

  useEffect(() => {
    if (!resume.data || !resume.isFetchedAfterMount || resume.isFetching) return
    setDomain(resume.data.name)
    if (resume.data.view) {
      setView(resume.data.view)
      setStep(3)
    }
  }, [resume.data, resume.isFetchedAfterMount, resume.isFetching])

  const detect = useMutation({
    mutationFn: async (name: string) => {
      const result = await detectMailDomain({ data: { organizationId, domain: name } })
      const existing = result.existingDomainId ? await getLinkedView(result.existingDomainId) : null
      return { result, view: existing?.view ?? null }
    },
    onSuccess: ({ result, view: savedView }) => {
      if (savedView) {
        setView(savedView)
        setStep(3)
        return
      }
      setManual(false)
      setDetection(result)
      setUseSubdomain(result.hasExistingMail)
      setPrefix(result.suggestedSubdomain.split('.')[0]!)
      setService(result.recommendation === 'cloudflare' && result.dnsHost?.id !== 'cloudflare' ? 'resend' : result.recommendation)
      setAccountId(undefined)
      setConnected(null)
      setStep(1)
    },
  })

  const start = useMutation({
    mutationFn: (input: { domain: string; providerId: string; manual?: boolean }) =>
      startMailDomain({ data: { organizationId, input } }),
    onSuccess: (next) => {
      onChanged?.()
      setView(next)
      setStep(3)
    },
  })

  const accounts = detection?.connections.filter((connection) => connection.driver === service
    && (connection.capabilities.receive || connection.capabilities.send)
    && (service !== 'cloudflare' || connection.canManageZone)) ?? []
  const reusable = accountId === undefined && accounts.length === 1 ? accounts[0] : accounts.find((account) => account.id === accountId)
  const addNew = accountId === ''

  function startWithAccount(account: Connection) {
    start.mutate({ domain: chosenDomain, providerId: account.id, manual })
  }

  function suggestSubdomain() {
    if (!view) return
    if (detection?.hasExistingMail && view.domain.name === detection.domain) {
      setUseSubdomain(true)
      setPrefix(detection.suggestedSubdomain.split('.')[0]!)
      setStep(1)
    } else {
      setDomain(`agents.${view.domain.name}`)
      setStep(0)
    }
  }

  async function finishTest() {
    if (!view || view.ready) return onFinished(view ?? undefined)
    const checked = await checkDomainSetup({ data: { organizationId, domainId: view.domain.id } })
    onChanged?.()
    await onFinished(checked)
  }

  async function openInbox(inbox: Inbox) {
    await finishTest()
    if (workspace) workspace.setOrganizationId(organizationId)
    else rememberWorkspace(organizationId)
    await navigate({ to: '/inbox', search: { view: 'inbox', inboxId: inbox.id } })
  }

  const stepper = <Stepper labels={stepLabels.map((label) => t(`onboarding.steps.${label}`))} current={step} />
  const content = (
    <>
      {variant === 'dialog'
        ? <div className="border-b border-border/70 px-6 py-3">{stepper}</div>
        : <CardHeader>{stepper}</CardHeader>}
      {step === 0 && (
        <>
          <Body {...bodyProps}>
            <form id={domainField} className="space-y-2" onSubmit={(event) => {
              event.preventDefault()
              if (cleaned.length < 3 || detect.isPending || resume.isFetching) return
              setDomain(cleaned)
              detect.mutate(cleaned)
            }}>
              <Label htmlFor={`${domainField}-name`} className="text-sm font-semibold">{t('onboarding.domain.title')}</Label>
              <Input id={`${domainField}-name`} autoFocus autoComplete="off" spellCheck={false} inputMode="url"
                className="font-mono" placeholder={t('domains.name.placeholder')} value={domain}
                disabled={resume.isFetching || detect.isPending}
                onChange={(event) => setDomain(event.target.value)} aria-describedby={`${domainField}-hint`} />
              <p id={`${domainField}-hint`} className={mutedText}>{t('domains.name.hint')}</p>
            </form>
            {(detect.isError || resume.isError) && (
              <FlowError>{errorText(detect.error ?? resume.error, t('common.unexpectedError'))}</FlowError>
            )}
          </Body>
          <Footer className={footerStyle}>
            {onCancel && <Button variant="ghost" size="sm" onClick={onCancel}>{t('common.cancel')}</Button>}
            <Button type="submit" form={domainField} size="sm"
              loading={detect.isPending || resume.isFetching} disabled={cleaned.length < 3}>
              {t('common.continue')}
            </Button>
          </Footer>
        </>
      )}
      {step === 1 && detection && (
        <>
          <Body {...bodyProps}>
            <fieldset disabled={start.isPending} className="min-w-0 space-y-4">
              <SetupModeChoice cloudflare={service === 'cloudflare'} manual={manual} disabled={start.isPending} onChange={(next) => {
                setManual(next)
                setAccountId(undefined)
                setConnected(null)
                start.reset()
              }} />
              <MailPlanStep detection={detection} useSubdomain={useSubdomain} onAddressChange={setUseSubdomain}
                prefix={prefix} onPrefixChange={setPrefix} service={service} onServiceChange={(driver) => {
                  setService(driver)
                  setAccountId(undefined)
                  start.reset()
                }} accounts={accounts} accountId={addNew ? '' : reusable?.id} onAccountChange={setAccountId} />
            </fieldset>
            {start.isError && <FlowError>{errorText(start.error, t('common.unexpectedError'))}</FlowError>}
          </Body>
          <Footer className={footerStyle}>
            <Button variant="outline" size="sm" disabled={start.isPending} onClick={() => setStep(0)}>{t('common.back')}</Button>
            <Button size="sm" loading={start.isPending} disabled={(useSubdomain && !prefixValid) || (accounts.length > 0 && !reusable && !addNew)}
              onClick={() => {
                if (reusable && !manual) {
                  startWithAccount(reusable)
                  return
                }
                setConnected(reusable ?? null)
                start.reset()
                setStep(2)
              }}>
              {t('common.continue')}
            </Button>
          </Footer>
        </>
      )}
      {step === 2 && service !== 'cloudflare' && manualChoice && !connected && (
        <Body {...bodyProps}>
          <details className="space-y-2">
            <summary className="cursor-pointer text-sm font-medium">{t('providers.setupGuideLink')}</summary>
            <ProviderGuidePanel guideKey={service} />
          </details>
          <ProviderCreateForm organizationId={organizationId} driver={service} onCancel={() => setStep(1)}
            onCreated={(provider) => {
              onChanged?.()
              setConnected(provider)
              setAccountId(provider.id)
              setDetection((current) => current && ({
                ...current, connections: [...current.connections, { ...provider, canManageZone: false }],
              }))
            }} />
        </Body>
      )}
      {step === 2 && (!manual || connected) && (
        <>
          <Body {...bodyProps}>
            {manual && connected ? (
              <ManualGuide organizationId={organizationId} connection={connected} />
            ) : (
              <ConnectAccountCard key={service} organizationId={organizationId} driver={service} domain={chosenDomain}
                roles={{ receive: true, send: true }} onConnected={provider => { setConnected(provider); onChanged?.() }} />
            )}
            {start.isError && <FlowError>{errorText(start.error, t('common.unexpectedError'))}</FlowError>}
          </Body>
          <Footer className={footerStyle}>
            <Button variant="outline" size="sm" disabled={start.isPending} onClick={() => setStep(1)}>{t('common.back')}</Button>
            <Button size="sm" loading={start.isPending} disabled={!connected} onClick={() => {
              if (connected) startWithAccount(connected)
            }}>
              {t('common.continue')}
            </Button>
          </Footer>
        </>
      )}
      {step === 3 && view && (
        <RecordsStep organizationId={organizationId} variant={variant} view={view} onView={next => { setView(next); onChanged?.() }}
          onSuggestSubdomain={suggestSubdomain} onContinue={() => setStep(4)} onClose={() => { void onFinished(view) }} />
      )}
      {step === 4 && view && (
        <TestStep organizationId={organizationId} variant={variant} view={view}
          onOpenInbox={openInbox} onDone={finishTest} />
      )}
    </>
  )

  return variant === 'page' ? <Card>{content}</Card> : content
}

function FlowError({ children }: { children: ReactNode }) {
  return <Alert variant="destructive"><XCircle /><AlertDescription>{children}</AlertDescription></Alert>
}

export function SetupModeChoice({ cloudflare, manual, onChange, disabled = false }: {
  cloudflare: boolean
  manual: boolean
  onChange: (manual: boolean) => void
  disabled?: boolean
}) {
  const { t } = useTranslation()
  if (cloudflare) return null
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        {[false, true].map((mode) => (
          <Button key={String(mode)} type="button" variant="outline" size="sm" disabled={disabled}
            aria-pressed={manual === mode} className={cn(manual === mode && selectedClass)} onClick={() => onChange(mode)}>
            {t(mode ? 'providers.enterSettingsManually' : 'providerSetup.automatic')}
          </Button>
        ))}
      </div>
      <p className={mutedText}>{t(manual ? 'onboarding.connect.manualHint' : 'onboarding.connect.automaticHint')}</p>
    </div>
  )
}

function ManualGuide({ organizationId, connection }: { organizationId: string; connection: Connection }) {
  const { t } = useTranslation()
  const providers = useQuery({
    ...providersOptions(organizationId),
    refetchOnMount: 'always',
  })
  const url = providers.data?.find((provider) => provider.id === connection.id)?.webhookUrl
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium">{connection.name}</span>
        {connection.capabilities.receive && <Badge variant="outline">{t('providers.cap.receiving')}</Badge>}
        {connection.capabilities.send && <Badge variant="outline">{t('providers.cap.sending')}</Badge>}
      </div>
      {providers.isPending && <p role="status" className={mutedText}>{t('common.loading')}</p>}
      {!providers.isFetching && !url && (
        <div className="space-y-2">
          <FlowError>{errorText(providers.error, t('common.unexpectedError'))}</FlowError>
          <Button size="sm" variant="outline" onClick={() => void providers.refetch()}>{t('common.retry')}</Button>
        </div>
      )}
      <ProviderGuidePanel guideKey={connection.driver} copyableValues={url ? [{ label: t('providers.webhookEndpoint'), value: url }] : undefined} />
    </>
  )
}

export function MailPlanStep({
  detection, useSubdomain, onAddressChange, prefix, onPrefixChange, service, onServiceChange, accounts = [], accountId, onAccountChange,
}: {
  detection: MailDomainDetection
  useSubdomain: boolean
  onAddressChange: (useSubdomain: boolean) => void
  prefix: string
  onPrefixChange: (prefix: string) => void
  service: MailProviderDriver
  onServiceChange: (driver: MailProviderDriver) => void
  accounts?: Connection[]
  accountId?: string
  onAccountChange: (id: string) => void
}) {
  const { t } = useTranslation()
  const addressGroup = useId()
  const { domain, dnsHost, mailHost, hasExistingMail } = detection
  const sub = `${prefix}.${domain}`
  const cfDisabled = dnsHost?.id !== 'cloudflare'

  function selectOnEnter(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Enter') {
      event.preventDefault()
      event.currentTarget.click()
    }
  }

  return (
    <div className="space-y-4">
      <section className="space-y-2">
        <h3 className="text-sm font-semibold">{t('onboarding.plan.found')}</h3>
        <ul className="divide-y divide-border/70 rounded-xl border border-border/80 text-sm">
          <li className="flex items-center gap-2 px-3 py-2.5">
            {dnsHost?.id === 'cloudflare' ? <ProviderBrandIcon driver={dnsHost.id} size="sm" /> : <Globe className="size-4 shrink-0 text-muted-foreground" />}
            {dnsHost ? t('onboarding.plan.dnsHost', { host: dnsHost.name }) : t('onboarding.plan.unknownDnsHost')}
          </li>
          <li className="flex items-center gap-2 px-3 py-2.5">
            {mailHost && drivers.some((driver) => driver === mailHost.id) && <ProviderBrandIcon driver={mailHost.id} size="sm" />}
            {mailHost ? t('onboarding.plan.mailHost', { host: mailHost.name }) : t('onboarding.plan.noMailHost')}
          </li>
        </ul>
      </section>
      {hasExistingMail && (
        <fieldset className="space-y-2">
          <legend className="text-sm font-semibold">{t('onboarding.plan.addressChoice')}</legend>
          <div className={cn(panelClass, useSubdomain && selectedClass)}>
            <label className="flex cursor-pointer items-start gap-2">
              <input className="mt-1 shrink-0 accent-primary" name={addressGroup} type="radio" role="radio" checked={useSubdomain}
                onChange={() => onAddressChange(true)} onKeyDown={selectOnEnter} />
              <span className="min-w-0 space-y-1">
                <span className="flex flex-wrap items-center gap-2 text-sm font-semibold">
                  <span className="break-all">{t('onboarding.plan.useAddress', { domain: sub })}</span>
                  <Badge variant="default">{t('providerSetup.recommended')}</Badge>
                </span>
                <span className={cn('block break-words', mutedText)}>{t('onboarding.plan.subdomainHint', { sub })}</span>
              </span>
            </label>
            {useSubdomain && (
              <div className="mt-2 flex items-center gap-1 pl-6">
                <Input aria-label={t('onboarding.plan.prefix')} aria-invalid={!/^[a-z0-9-]{1,40}$/.test(prefix)}
                  autoComplete="off" spellCheck={false} className="h-7 w-24 font-mono text-xs"
                  maxLength={40} value={prefix} onChange={(event) => onPrefixChange(event.target.value.toLowerCase())} />
                <span className="break-all font-mono text-xs text-muted-foreground">{`.${domain}`}</span>
              </div>
            )}
            {useSubdomain && !/^[a-z0-9-]{1,40}$/.test(prefix) && (
              <p className="mt-2 pl-6 text-xs text-destructive">{t('onboarding.plan.invalidPrefix')}</p>
            )}
          </div>
          <label className={cn(panelClass, 'flex cursor-pointer items-start gap-2', !useSubdomain && selectedClass)}>
            <input className="mt-1 shrink-0 accent-primary" name={addressGroup} type="radio" role="radio" checked={!useSubdomain}
              onChange={() => onAddressChange(false)} onKeyDown={selectOnEnter} />
            <span className="min-w-0 space-y-1">
              <span className="flex flex-wrap items-center gap-2 text-sm font-semibold">
                <span className="break-all">{t('onboarding.plan.useAddress', { domain })}</span>
                <Badge variant="warning">{t('onboarding.plan.movesMail')}</Badge>
              </span>
              <span className={cn('block', mutedText)}>{t('onboarding.plan.apexHint')}</span>
            </span>
          </label>
        </fieldset>
      )}
      <section className="space-y-3">
        <h3 className="text-sm font-semibold">{t('onboarding.plan.services')}</h3>
        <div className="flex flex-wrap items-center gap-2">
          {drivers.map((driver) => {
            const disabled = driver === 'cloudflare' && cfDisabled
            const tile = (
              <Button variant="outline" size="sm" disabled={disabled} aria-pressed={service === driver}
                className={cn('h-9 gap-1.5 px-1.5 pr-2', service === driver && selectedClass)}
                onClick={() => onServiceChange(driver)}>
                <ProviderBrandIcon driver={driver} size="sm" />
                {t(`providers.drivers.${driver}`)}
              </Button>
            )
            if (!disabled) return <span key={driver}>{tile}</span>
            return (
              <Tooltip key={driver}>
                <TooltipTrigger asChild>
                  <span className="inline-flex" tabIndex={0} aria-label={t('onboarding.plan.cloudflareDns')}>{tile}</span>
                </TooltipTrigger>
                <TooltipContent>{t('onboarding.plan.cloudflareDns')}</TooltipContent>
              </Tooltip>
            )
          })}
        </div>
        {accounts.length === 1 && accountId && (
          <p className={cn('flex items-center gap-1.5', mutedText)}>
            <CheckCircle2 className="size-3.5 shrink-0 text-success" />
            {t('onboarding.plan.reuse', { name: accounts[0]!.name })}
          </p>
        )}
        {accounts.length > 0 && (
          <Select value={accountId === '' ? 'new' : accountId ?? ''} onValueChange={(id) => onAccountChange(id === 'new' ? '' : id)}>
            <SelectTrigger aria-label={t('onboarding.plan.services')}><SelectValue placeholder={t('onboarding.plan.services')} /></SelectTrigger>
            <SelectContent>
              {accounts.map((account) => <SelectItem key={account.id} value={account.id}>{account.name}</SelectItem>)}
              <SelectItem value="new">{t('providers.addProvider')}</SelectItem>
            </SelectContent>
          </Select>
        )}
      </section>
    </div>
  )
}

const permissionKeys = {
  workersScripts: 'onboarding.connect.permissions.workersScripts',
  zone: 'onboarding.connect.permissions.zone',
  zoneSettings: 'onboarding.connect.permissions.zoneSettings',
  dns: 'onboarding.connect.permissions.dns',
  emailRoutingRules: 'onboarding.connect.permissions.emailRoutingRules',
  emailSending: 'onboarding.connect.permissions.emailSending',
} as const satisfies Record<CloudflarePermissionId, string>

type ConnectionProblem = Extract<ConnectMailAccountResult, { ok: false }>

function InlineConnectError({ children }: { children: ReactNode }) {
  return (
    <div role="alert" className="flex items-start gap-1.5 text-xs text-destructive">
      <XCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
      <div>{children}</div>
    </div>
  )
}

export function ConnectAccountFeedback({ result, domain }: { result: ConnectionProblem; domain?: string }) {
  const { t } = useTranslation()
  switch (result.problem) {
    case 'rateLimited':
      return <InlineConnectError>{t('settings.decisionErrors.rate_limited')}</InlineConnectError>
    case 'permission':
      return <InlineConnectError>{t('onboarding.connect.resendInstructions')}</InlineConnectError>
    case 'invalidCredentials':
      return <InlineConnectError>{t('onboarding.connect.invalidCredentials')}</InlineConnectError>
    case 'missingPermissions':
      return (
        <InlineConnectError>
          <p>{t('onboarding.connect.missingPermissions')}</p>
          <ul className="list-disc pl-4">
            {result.missingPermissions?.map((id) => {
              const key = Object.hasOwn(permissionKeys, id) ? permissionKeys[id as CloudflarePermissionId] : undefined
              return <li key={id} className="font-mono text-xs">{key ? t(key) : id}</li>
            })}
          </ul>
          {result.missingPermissions?.some((id) => Object.hasOwn(permissionKeys, id)) && <p>{t('onboarding.connect.editToken')}</p>}
        </InlineConnectError>
      )
    case 'zoneNotFound':
      return <InlineConnectError>{domain ? t('onboarding.connect.zoneNotFound', { domain }) : t('onboarding.connect.vendorError')}</InlineConnectError>
    case 'vendor':
      return <InlineConnectError>{result.message ?? t('onboarding.connect.vendorError')}</InlineConnectError>
    case 'publicAddress':
      return null
  }
}

const checkPermissions = {
  token: null, zones: 'zone', dns: 'dns', zoneSettings: 'zoneSettings',
  routingRules: 'emailRoutingRules', workers: 'workersScripts', sending: 'emailSending',
} as const satisfies typeof import('@openagentinbox/providers').cloudflareChecks

const checkLabels = {
  token: 'providers.fields.apiToken',
  zones: 'nav.domains',
  dns: 'domains.steps.records',
  zoneSettings: 'onboarding.connect.checkLabels.zoneSettings',
  routingRules: 'onboarding.connect.checkLabels.routingRules',
  workers: 'onboarding.connect.checkLabels.workers',
  sending: 'onboarding.connect.checkLabels.sending',
} as const

export function CloudflareChecklist({ result, retry }: { result?: CloudflareTokenResult; retry: () => void }) {
  const { t } = useTranslation()
  if (result?.status === 'invalid') return <InlineConnectError>{t('onboarding.connect.invalidToken')}</InlineConnectError>
  const checks = result?.checks ?? (Object.keys(checkPermissions) as (keyof typeof checkPermissions)[]).map(key => ({ key, state: undefined }))
  return <div className="space-y-2 text-sm" aria-live="polite">
    {checks.map(({ key, state }) => {
      const permission = checkPermissions[key]
      const Icon = !state ? Loader2 : state === 'pass' ? CheckCircle2 : state === 'missing' ? XCircle : Minus
      return <div key={key} className={cn('flex items-start gap-2', state === 'missing' && 'text-destructive',
        state === 'unavailable' && 'text-warning-soft-foreground', (!state || state === 'skipped') && 'text-muted-foreground')}>
        <Icon className={cn('mt-0.5 size-4 shrink-0', state === 'pass' && 'text-success', !state && 'animate-spin')} />
        <div>
          {state === 'pass' ? t(`onboarding.connect.checks.${key}`) : t(checkLabels[key])}
          {permission && state === 'missing' && <p className="text-xs">{t('onboarding.connect.addPermission', { permission: t(permissionKeys[permission]) })}</p>}
          {state === 'unavailable' && <p className="text-xs">{t('onboarding.connect.sendingUnavailable')}</p>}
        </div>
      </div>
    })}
    {result?.status === 'incomplete' && result.checks.some(c => c.state === 'missing') && <Alert variant="warning">
      <AlertDescription>
        <p>{t('onboarding.connect.incompleteToken')}</p>
        <div className="mt-2 flex flex-wrap gap-2">
          <Button asChild variant="outline" size="sm"><a href="https://dash.cloudflare.com/profile/api-tokens" target="_blank" rel="noreferrer">
            {t('onboarding.connect.openTokens')}<ExternalLink className="size-3.5" />
          </a></Button>
          <Button type="button" size="sm" variant="outline" onClick={retry}>{t('onboarding.connect.checkAgain')}</Button>
        </div>
      </AlertDescription>
    </Alert>}
  </div>
}

export function ReceivingOnlyButton({ roles, check, disabled, onClick }: {
  roles: ConnectionRoles
  check?: CloudflareTokenResult
  disabled: boolean
  onClick: () => void
}) {
  const { t } = useTranslation()
  if (!roles.receive || check?.status !== 'incomplete' || !check.checks.every(({ key, state }) =>
    key === 'sending' ? state === 'missing' || state === 'unavailable' : state === 'pass')) return null
  return <Button size="sm" variant="secondary" disabled={disabled} onClick={onClick}>{t('onboarding.connect.receiveOnly')}</Button>
}

export function ConnectAccountCard({
  organizationId, driver, domain, roles, onConnected,
}: {
  organizationId: string
  driver: MailProviderDriver
  domain?: string
  roles: ConnectionRoles
  onConnected: (connection: Connection | null) => void
}) {
  const { t } = useTranslation()
  const workspace = useContext(WorkspaceContext)
  const fieldId = useId()
  const provider = t(`providers.drivers.${driver}`)
  const environment = useSetupEnvironment(organizationId)
  const [key, setKey] = useState('')
  const [region, setRegion] = useState<string>(sesRegions[0])
  const [accessKeyId, setAccessKeyId] = useState('')
  const [secretAccessKey, setSecretAccessKey] = useState('')
  const [sessionToken, setSessionToken] = useState('')
  const lastAttempt = useRef<ConnectMailAccountInput | null>(null)
  const inFlight = useRef(false)
  const { receive: roleReceive, send: roleSend } = roles

  const input = useMemo<ConnectMailAccountInput | null>(() => {
    const credentials = key.trim()
    const roles = { receive: roleReceive, send: roleSend }
    switch (driver) {
      case 'cloudflare':
        return credentials ? { driver, apiToken: credentials, domain, roles } : null
      case 'resend':
        return credentials ? { driver, apiKey: credentials, roles } : null
      case 'ses':
        return accessKeyId.trim() && secretAccessKey.trim() && region
          ? { driver, region, accessKeyId: accessKeyId.trim(), secretAccessKey: secretAccessKey.trim(), sessionToken: sessionToken.trim() || undefined, roles }
          : null
    }
  }, [accessKeyId, domain, driver, key, region, roleReceive, roleSend, secretAccessKey, sessionToken])

  const [attempt, setAttempt] = useState(0)
  const [checked, setChecked] = useState<{
    input: ConnectMailAccountInput; organizationId: string; attempt: number; result?: CloudflareTokenResult
  }>()
  const validToken = input?.driver === 'cloudflare' && /^[\x21-\x7e]{20,512}$/.test(input.apiToken)
  useEffect(() => {
    if (!validToken || input?.driver !== 'cloudflare') return
    let cancelled = false
    const timer = setTimeout(async () => {
      const result = await checkCloudflareToken({ data: { organizationId, apiToken: input.apiToken, domain: input.domain } }).catch(() => undefined)
      if (!cancelled) setChecked({ input, organizationId, attempt, result })
    }, 500)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [input, organizationId, attempt, validToken])
  const current = checked && checked.input === input && checked.organizationId === organizationId && checked.attempt === attempt ? checked : undefined
  const check = current?.result
  const recheck = () => setAttempt(value => value + 1)

  const connect = useMutation({
    gcTime: 0,
    mutationFn: (details: ConnectMailAccountInput) => connectMailAccount({ data: { organizationId, input: details } }),
    onSettled: () => { inFlight.current = false },
  })

  const { mutate } = connect
  const { refetch: refreshEnvironment } = environment
  const submit = useCallback((details: ConnectMailAccountInput | null) => {
    if (!details || inFlight.current) return
    inFlight.current = true
    lastAttempt.current = details
    mutate(details, {
      onSuccess: (result) => {
        if (result.ok) {
          if (result.steps.every((step) => step.status === 'done')
            && (!details.roles.receive || result.connection.capabilities.receive)
            && (!details.roles.send || result.connection.capabilities.send)) onConnected(result.connection)
        } else if (result.problem === 'publicAddress') {
          void refreshEnvironment()
        }
      },
    })
  }, [mutate, onConnected, refreshEnvironment])

  useEffect(() => {
    if (!input || lastAttempt.current === input || connect.isPending) return
    if (input.driver === 'cloudflare') return
    if (input.driver === 'resend' && (!input.apiKey.startsWith('re_') || input.apiKey.length <= 3)) return
    const timer = setTimeout(() => submit(input), 500)
    return () => clearTimeout(timer)
  }, [input, connect.isPending, submit])

  const result = connect.data
  const failedSteps = result?.ok && result.steps.some((step) => step.status === 'failed')
  const partial = result?.ok && (
    failedSteps
    || (roles.receive && !result.connection.capabilities.receive)
    || (lastAttempt.current?.roles.send && !result.connection.capabilities.send)
  )
  const connected = result?.ok && !partial
  const publicAddressProblem = result?.ok === false && result.problem === 'publicAddress'
  const session = useQuery({
    ...sessionQueryOptions,
    select: snapshot => snapshot.session,
    enabled: Boolean(publicAddressProblem && !workspace),
  })
  const env = environment.data
  const publicProblem = env?.publicOriginProblem
  const policy = env?.sesPolicy
  const checklist = Object.values(checkPermissions).filter(permission => permission !== null)
  const retry = partial || (result?.ok === false && (result.problem === 'vendor' || result.problem === 'rateLimited')) || connect.isError
  const hasCredential = driver === 'ses' ? Boolean(accessKeyId.trim() || secretAccessKey.trim() || sessionToken.trim()) : Boolean(input)
  const unavailable = !env && (driver === 'cloudflare' || driver === 'ses')

  function edit(setValue: (value: string) => void, value: string) {
    setValue(value)
    if (result || connect.isError) connect.reset()
  }

  return (
    <section className={cn(panelClass, 'space-y-4')}>
      <header className="flex flex-wrap items-center gap-2">
        <ProviderBrandIcon driver={driver} size="sm" />
        <h3 className="text-sm font-semibold">{t('onboarding.connect.title', { provider })}</h3>
        {roles.receive && <Badge variant="outline">{t('domains.service.receiving')}</Badge>}
        {roles.send && <Badge variant="outline">{t('domains.service.sending')}</Badge>}
      </header>

      {!connected && (
        <>
          <NumberedStep n={1}>
            {driver === 'cloudflare' && (
              <>
                <p>{t('onboarding.connect.cloudflareInstructions')}</p>
                {env && <Button asChild size="sm" variant="outline">
                  <a href={env.cloudflareTokenUrl} target="_blank" rel="noreferrer">
                    {t('providerSetup.cloudflare.createTokenButton')}<ExternalLink className="size-3.5" />
                  </a>
                </Button>}
                <h4 className="font-medium">{t('onboarding.connect.permissionsIncluded')}</h4>
                <ul className="list-disc space-y-1 pl-4">
                  {checklist.map((permission) => (
                    <li key={permission} className="font-mono text-xs">
                      {t(permissionKeys[permission])}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {driver === 'resend' && (
              <>
                <p>{t('onboarding.connect.resendInstructions')}</p>
                <Button asChild size="sm" variant="outline">
                  <a href="https://resend.com/api-keys" target="_blank" rel="noreferrer">
                    {t('onboarding.connect.openResendKeys')}<ExternalLink className="size-3.5" />
                  </a>
                </Button>
              </>
            )}
            {driver === 'ses' && (
              <>
                <p>{t('onboarding.connect.sesInstructions')}</p>
                <Button asChild size="sm" variant="outline">
                  <a href="https://console.aws.amazon.com/iam/" target="_blank" rel="noreferrer">
                    {t('providerSetup.ses.openIam')}<ExternalLink className="size-3.5" />
                  </a>
                </Button>
                {policy && (
                  <details>
                    <summary className="cursor-pointer text-xs">{t('providerSetup.ses.policyToggle')}</summary>
                    <pre className="my-2 max-h-56 overflow-auto rounded border p-2 font-mono text-xs">{policy}</pre>
                    <CopyButton value={policy} />
                  </details>
                )}
              </>
            )}
            {unavailable && environment.isError && <InlineConnectError>{t('onboarding.connect.instructionsUnavailable')}</InlineConnectError>}
          </NumberedStep>
          <NumberedStep n={2}>
            {driver === 'ses' ? (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor={`${fieldId}-region`}>{t('providers.fields.region')}</Label>
                  <Select value={region} onValueChange={(value) => edit(setRegion, value)} disabled={connect.isPending}>
                    <SelectTrigger id={`${fieldId}-region`} className="font-mono"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {sesRegions.map((region) => <SelectItem key={region} value={region}>{region}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor={`${fieldId}-id`}>{t('providers.fields.accessKeyId')}</Label>
                    <Input id={`${fieldId}-id`} className="font-mono" autoComplete="off" spellCheck={false}
                      value={accessKeyId} onChange={(event) => edit(setAccessKeyId, event.target.value)} disabled={connect.isPending} />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={`${fieldId}-secret`}>{t('providers.fields.secretAccessKey')}</Label>
                    <Input id={`${fieldId}-secret`} type="password" className="font-mono" autoComplete="off"
                      value={secretAccessKey} onChange={(event) => edit(setSecretAccessKey, event.target.value)} disabled={connect.isPending} />
                  </div>
                </div>
                <details>
                  <summary className="cursor-pointer text-xs">{t('onboarding.connect.moreOptions')}</summary>
                  <div className="mt-2 space-y-1.5">
                    <Label htmlFor={`${fieldId}-token`}>{t('onboarding.connect.optionalSessionToken')}</Label>
                    <Input id={`${fieldId}-token`} type="password" className="font-mono" autoComplete="off"
                      value={sessionToken} onChange={(event) => edit(setSessionToken, event.target.value)} disabled={connect.isPending} />
                  </div>
                </details>
              </>
            ) : (
              <>
                <Label htmlFor={`${fieldId}-key`}>{t(driver === 'cloudflare' ? 'onboarding.connect.pasteToken' : 'onboarding.connect.pasteKey')}</Label>
                <Input id={`${fieldId}-key`} type="password" className="font-mono" autoComplete="off"
                  value={key} onChange={(event) => edit(setKey, event.target.value)} disabled={connect.isPending} />
              </>
            )}
            {validToken && (current && !check
              ? <InlineConnectError>{t('onboarding.connect.vendorError')} <Button size="sm" variant="outline" onClick={recheck}>{t('onboarding.connect.checkAgain')}</Button></InlineConnectError>
              : <CloudflareChecklist result={check} retry={recheck} />)}
            {result?.ok === false && <ConnectAccountFeedback result={result} domain={domain} />}
            {connect.isError && <InlineConnectError>{t('onboarding.connect.vendorError')}</InlineConnectError>}
          </NumberedStep>
        </>
      )}
      {connect.isPending && (
        <p role="status" className={cn(mutedText, 'flex items-center gap-2')}>
          <Loader2 className="size-4 shrink-0 animate-spin" />{t('onboarding.connect.connecting', { provider })}
        </p>
      )}
      {result?.ok && (
        <div className="space-y-2" aria-live="polite">
          <p className="flex items-center gap-2 text-sm font-medium">
            {partial ? t('providerSetup.results.partialTitle') : (
              <><CheckCircle2 className="size-4 shrink-0 text-success" />{t('onboarding.connect.connected')}</>
            )}
          </p>
          {result.steps.length > 0 && <StepResults steps={result.steps} region={region} />}
          {partial && !failedSteps && <InlineConnectError>{t('onboarding.connect.vendorError')}</InlineConnectError>}
        </div>
      )}
      {publicAddressProblem && publicProblem && (
        <PublicAddressWarning problem={publicProblem} origin={env.publicOrigin}
          isPlatformAdmin={workspace?.isPlatformAdmin ?? Boolean(session.data?.user.role?.split(',').includes('admin'))} />
      )}
      {publicAddressProblem && !env && <FlowError>{t('providerSetup.publicAddress.title')}</FlowError>}
      {!connected && hasCredential && (
        <div className="flex flex-wrap justify-end gap-2">
          {input?.driver === 'cloudflare' && <ReceivingOnlyButton roles={roles} check={check} disabled={connect.isPending}
            onClick={() => submit({ ...input, roles: { receive: true, send: false } })} />}
          <Button size="sm" variant="outline" disabled={!input || connect.isPending || (driver === 'cloudflare' && check?.status !== 'ready')} onClick={() => submit(input)}>
            {retry ? t('common.retry') : t('onboarding.connect.action')}
          </Button>
        </div>
      )}
    </section>
  )
}

export function TestStep({
  organizationId, variant, view, onOpenInbox, onDone,
}: {
  organizationId: string
  variant: Variant
  view: DomainSetupView
  onOpenInbox: (inbox: Inbox) => Promise<void>
  onDone: () => void | Promise<void>
}) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const inboxField = useId()
  const domain = view.domain.name
  const [localPart, setLocalPart] = useState<string>(() => t('onboarding.test.defaultLocalPart'))
  const [displayName, setDisplayName] = useState<string>(() => t('onboarding.test.defaultDisplayName'))
  const [openError, setOpenError] = useState(false)
  const finish = useMutation({ mutationFn: async () => onDone() })
  const inboxes = useQuery(inboxesOptions(organizationId))
  const created = useMutation({
    mutationFn: () => createInbox({ data: {
      organizationId,
      inbox: { domainId: view.domain.id, localPart: localPart.trim(), displayName: displayName.trim() || null },
    } }),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: inboxesOptions(organizationId).queryKey }) },
  })
  const inbox = created.data ?? inboxes.data?.find((item) => item.domainId === view.domain.id && item.active)
  const Body = variant === 'dialog' ? DialogBody : CardContent
  const Footer = variant === 'dialog' ? DialogFooter : CardFooter

  return (
    <>
      <Body className="space-y-4">
        {inboxes.isPending && <p role="status" className={mutedText}>{t('common.loading')}</p>}
        {inboxes.isError && (
          <div className="space-y-2">
            <FlowError>{errorText(inboxes.error, t('common.unexpectedError'))}</FlowError>
            <Button size="sm" variant="outline" onClick={() => void inboxes.refetch()}>{t('common.retry')}</Button>
          </div>
        )}
        {!inbox && inboxes.isSuccess && (
          <form className="space-y-3" onSubmit={(event) => {
            event.preventDefault()
            if (!created.isPending && localPart.trim()) created.mutate()
          }}>
            <h3 className="text-sm font-semibold">{t('onboarding.test.createInbox')}</h3>
            <div className="space-y-1.5">
              <Label htmlFor={`${inboxField}-local`}>{t('inboxes.emailAddress')}</Label>
              <div className="flex items-center rounded-xl border border-input">
                <Input id={`${inboxField}-local`} required autoComplete="off" spellCheck={false} maxLength={64}
                  className="min-w-16 border-0 font-mono" value={localPart} onChange={(event) => setLocalPart(event.target.value)} />
                <span className="min-w-0 break-all px-2 font-mono text-xs text-muted-foreground">
                  {t('onboarding.test.domainSuffix', { domain })}
                </span>
              </div>
              {view.domain.subaddressing && view.services.receiving && (
                <PlusAddressingHint domain={domain} native={view.native}
                  name={localPart.trim() || t('inboxes.emailLocalPartPlaceholder')} />
              )}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${inboxField}-name`}>{t('inboxes.displayName')}</Label>
              <Input id={`${inboxField}-name`} maxLength={120} value={displayName} onChange={(event) => setDisplayName(event.target.value)} />
            </div>
            {created.isError && <FlowError>{errorText(created.error, t('common.unexpectedError'))}</FlowError>}
            <Button size="sm" type="submit" disabled={!localPart.trim() || created.isPending}>
              {t('inboxes.createButton')}
            </Button>
          </form>
        )}
        {inbox && (
          <div className={cn(panelClass, 'space-y-3')}>
            <p className="break-all font-mono text-xs font-medium">{inbox.email}</p>
            {view.services.sending ? (
              <SendTest key={inbox.id} organizationId={organizationId} inboxId={inbox.id} provider={t(`providers.drivers.${view.services.sending.driver}`)}
                loopback={Boolean(view.services.receiving)} />
            ) : (
              <ReceiveTest key={inbox.id} organizationId={organizationId} inbox={inbox} />
            )}
          </div>
        )}
        {(openError || finish.isError) && <FlowError>{t('common.unexpectedError')}</FlowError>}
      </Body>
      <Footer className={cn(footerClass, variant === 'dialog' && 'px-6')}>
        <Button variant="outline" size="sm" disabled={finish.isPending} onClick={() => finish.mutate()}>{t('providerSetup.done')}</Button>
        <Button size="sm" disabled={!inbox} onClick={() => {
          if (inbox) void onOpenInbox(inbox).catch(() => setOpenError(true))
        }}>{t('onboarding.test.openInbox')}</Button>
      </Footer>
    </>
  )
}

const pollInterval = 4000
const sendWindow = 3 * 60_000
const receiveWindow = 5 * 60_000

function useTimedOut(deadline: number | null) {
  const [expired, setExpired] = useState<number | null>(null)
  useEffect(() => {
    if (deadline === null) return
    const timer = setTimeout(() => setExpired(deadline), Math.max(0, deadline - Date.now()))
    return () => clearTimeout(timer)
  }, [deadline])
  return deadline !== null && expired === deadline
}

function SendTest({
  organizationId, inboxId, provider, loopback,
}: {
  organizationId: string
  inboxId: string
  provider: string
  loopback: boolean
}) {
  const { t } = useTranslation()
  const recipientField = useId()
  const workspace = useContext(WorkspaceContext)
  const [recipient, setRecipient] = useState<string | undefined>()
  const session = useQuery({
    ...sessionQueryOptions,
    select: snapshot => snapshot.session,
    enabled: !loopback && !workspace,
  })
  const to = recipient ?? workspace?.user.email ?? session.data?.user.email ?? ''
  const send = useMutation({
    mutationFn: async () => ({
      ...(await startDeliveryTest({ data: { organizationId, input: { inboxId, ...(loopback ? {} : { to: to.trim() }) } } })),
      deadline: Date.now() + sendWindow,
    }),
  })
  const test = send.data
  const timedOut = useTimedOut(test?.deadline ?? null)
  const status = useQuery({
    queryKey: ['onboarding-send-test', organizationId, inboxId, test?.token],
    queryFn: () => getDeliveryTestStatus({ data: { organizationId, input: { inboxId, token: test!.token } } }),
    enabled: Boolean(test) && !timedOut,
    refetchInterval: (query) => {
      if (!test || Date.now() >= test.deadline) return false
      const data = query.state.data
      return deliveryFinished(data?.sent, data?.received, test.mode) ? false : pollInterval
    },
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  })
  const polling = Boolean(test && !timedOut && !deliveryFinished(status.data?.sent, status.data?.received, test.mode))
  const outcome = status.data?.sent

  return (
    <>
      <form className="space-y-2" onSubmit={(event) => {
        event.preventDefault()
        if (!send.isPending && !polling) send.mutate()
      }}>
        {!loopback && (
          <div className="space-y-1.5">
            <Label htmlFor={recipientField}>{t('onboarding.test.recipient')}</Label>
            <Input id={recipientField} type="email" required value={to} onChange={(event) => setRecipient(event.target.value)} />
          </div>
        )}
        <Button size="sm" type="submit" loading={send.isPending} disabled={polling || (!loopback && !to.trim())}>
          {t('onboarding.test.send')}
        </Button>
      </form>
      {send.isError && <FlowError>{errorText(send.error, t('common.unexpectedError'))}</FlowError>}
      {test && (
        <div className="divide-y rounded-xl border border-border/80" aria-live="polite">
          <TestRow label={t(outcome === 'accepted' || outcome === 'delivered' ? 'onboarding.test.sent' : 'providers.cap.sending')}>
            {outcome === 'accepted' ? t('onboarding.test.accepted', { provider })
              : outcome === 'unknown' && status.data?.responseCode ? t('common.unknown')
              : outcome === 'delivered' || outcome === 'bounced' || outcome === 'failed'
                ? t(`inbox.status.${outcome}`) : t('onboarding.test.waiting')}
          </TestRow>
          <DeliveryFeedback status={outcome} responseCode={status.data?.responseCode}
            responseDetail={status.data?.responseDetail}
            deliveryIssue={status.data && 'deliveryIssue' in status.data ? status.data.deliveryIssue : undefined} />
          {test.mode === 'loopback' && status.data?.received && <p className="px-3 py-2 text-xs text-success">{t('onboarding.test.confirmed')}</p>}
          {test.mode === 'loopback' && outcome !== 'failed' && outcome !== 'bounced' && <ReceivedRow receivedAt={status.data?.receivedAt} timedOut={timedOut} />}
        </div>
      )}
      {status.isError && <p className={mutedText} role="status">{t('onboarding.test.statusUnavailable')}</p>}
    </>
  )
}

function deliveryFinished(
  outcome: Awaited<ReturnType<typeof getDeliveryTestStatus>>['sent'] | undefined,
  received: boolean | undefined,
  mode: 'loopback' | 'outbound',
) {
  if (outcome === 'bounced' || outcome === 'failed') return true
  if (mode === 'outbound') return outcome === 'delivered'
  return Boolean(received && (outcome === 'delivered' || outcome === 'accepted'))
}

export function createReceiveChallenge() {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  const token = Array.from(crypto.getRandomValues(new Uint8Array(10)), (byte) => alphabet[byte & 31]).join('')
  return { token, subject: 'OpenAgentInbox delivery test ' + token }
}

function ReceiveTest({ organizationId, inbox }: { organizationId: string; inbox: Pick<Inbox, 'id' | 'email'> }) {
  const { t } = useTranslation()
  const [challenge, setChallenge] = useState<ReturnType<typeof createReceiveChallenge>>()
  const [deadline, setDeadline] = useState<number | null>(null)
  useEffect(() => {
    setChallenge(createReceiveChallenge())
    setDeadline(Date.now() + receiveWindow)
  }, [])
  const token = challenge?.token ?? ''
  const timedOut = useTimedOut(deadline)
  const received = useQuery({
    queryKey: ['onboarding-receive-test', organizationId, inbox.id, token],
    queryFn: () => getDeliveryTestStatus({ data: { organizationId, input: { inboxId: inbox.id, token } } }),
    enabled: Boolean(token) && !timedOut,
    refetchInterval: (query) => query.state.data?.received || !deadline || Date.now() >= deadline ? false : pollInterval,
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  })

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm">{t('onboarding.test.exactSubject', { address: inbox.email })}</p>
        <CopyButton value={inbox.email} variant="ghost" size="icon-sm" />
      </div>
      {challenge && (
        <div className="flex items-center gap-2 rounded-lg bg-muted px-3 py-2">
          <code className="min-w-0 flex-1 break-all text-xs">{challenge.subject}</code>
          <CopyButton value={challenge.subject} variant="ghost" size="icon-sm" />
        </div>
      )}
      <div className="rounded-xl border border-border/80" aria-live="polite">
        {received.data?.received && <p className="px-3 pt-2 text-xs font-medium text-success">{t('onboarding.test.confirmed')}</p>}
        <ReceivedRow receivedAt={received.data?.receivedAt} timedOut={timedOut} />
      </div>
      {received.isError && <p className={mutedText} role="status">{t('onboarding.test.statusUnavailable')}</p>}
      {timedOut && !received.data?.received && (
        <Button size="sm" variant="outline" onClick={() => setDeadline(Date.now() + receiveWindow)}>{t('common.retry')}</Button>
      )}
    </>
  )
}

function TestRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap justify-between gap-x-4 gap-y-1 px-3 py-2 text-xs">
      <span className="font-semibold">{label}</span>
      <div className="text-muted-foreground">{children}</div>
    </div>
  )
}

function ReceivedRow({ receivedAt, timedOut }: { receivedAt?: string | Date | null; timedOut: boolean }) {
  const { t, i18n } = useTranslation()
  const minutes = receivedAt ? Math.max(0, Math.floor((Date.now() - new Date(receivedAt).getTime()) / 60_000)) : 0
  const format = new Intl.RelativeTimeFormat(i18n.resolvedLanguage, { numeric: 'auto' })
  const relativeTime = minutes >= 60 ? format.format(-Math.floor(minutes / 60), 'hour') : format.format(-minutes, 'minute')
  return (
    <TestRow label={t(receivedAt ? 'onboarding.test.received' : 'providers.cap.receiving')}>
      {receivedAt ? t('onboarding.test.arrived', { relativeTime }) : timedOut ? (
        <>
          <p>{t('onboarding.test.notReceived')}</p>
          <p className={mutedText}>{t('onboarding.test.dnsDelay')}</p>
        </>
      ) : t('onboarding.test.waitingForMail')}
    </TestRow>
  )
}
