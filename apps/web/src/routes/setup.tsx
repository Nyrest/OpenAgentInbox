import type { SetupState } from '@openagentinbox/shared'
import { createFileRoute, Link, redirect, useNavigate } from '@tanstack/react-router'
import { ArrowLeft, ArrowRight, CheckCircle2, Lock, Sparkles } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { BrandLogo, ProviderBrandIcon } from '@/components/brand-icons'
import { LanguageSwitcher, ThemeSwitcher } from '@/components/preference-controls'
import { ProviderGuidePanel } from '@/components/provider-guide-panel'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useToast } from '@/components/ui/toast'
import { cn } from '@/lib/utils'
import {
  guideKeyFor,
  INBOUND_DRIVER_FIELDS,
  OUTBOUND_DRIVER_FIELDS,
  type GuideKey,
  type ProviderFieldSpec,
} from '@/lib/vendor-guides'
import { getCurrentSession } from '@/server/auth.functions'
import { getSetupState, saveSetupStep, skipSetupStep, testSetupConnection } from '@/server/setup.functions'

export const Route = createFileRoute('/setup')({
  beforeLoad: async () => {
    const session = await getCurrentSession()
    if (!session) throw redirect({ to: '/login' })
  },
  loader: async () => {
    try {
      return await getSetupState()
    } catch {
      return null
    }
  },
  component: SetupWizardPage,
})

type WizardTab = 'inbound' | 'outbound' | 'ai'
const WIZARD_TABS: readonly WizardTab[] = ['inbound', 'outbound', 'ai']

const MAIL_STEP_DRIVERS: Record<'inbound' | 'outbound', readonly string[]> = {
  inbound: ['cloudflare', 'resend', 'ses', 'imap', 'pop3'],
  outbound: ['cloudflare', 'resend', 'ses', 'smtp'],
}

const AI_STEP_FIELDS: Record<'embedding' | 'reranker', Omit<ProviderFieldSpec, 'labelKey'>[]> = {
  embedding: [
    { key: 'baseUrl', required: true, placeholder: 'https://api.openai.com/v1' },
    { key: 'model', required: true, placeholder: 'text-embedding-3-small' },
    { key: 'dimensions', placeholder: '1536' },
    { key: 'apiKey', secret: true },
  ],
  reranker: [
    { key: 'baseUrl', required: true, placeholder: 'https://api.cohere.com/v2' },
    { key: 'model', required: true, placeholder: 'rerank-v3.5' },
    { key: 'apiKey', secret: true },
  ],
}

function cleanFieldRecord(values: Record<string, string>, lockedFields: readonly string[]) {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(values)) {
    if (v.trim() !== '' && !lockedFields.includes(k)) out[k] = v.trim()
  }
  return out
}

function SetupWizardPage() {
  const { t } = useTranslation()
  const { notify } = useToast()
  const navigate = useNavigate()
  const initial = Route.useLoaderData()
  const [setupState, setSetupState] = useState<SetupState | null>(initial)
  const [activeIndex, setActiveIndex] = useState(() => {
    if (!initial) return 0
    if (initial.steps.inbound.status === 'pending') return 0
    if (initial.steps.outbound.status === 'pending') return 1
    if (initial.steps.embedding.status === 'pending' || initial.steps.reranker.status === 'pending') return 2
    return 0
  })

  const tab = WIZARD_TABS[activeIndex]!
  const mailStep: 'inbound' | 'outbound' | null = tab === 'inbound' || tab === 'outbound' ? tab : null
  const mailStepState = mailStep ? setupState?.steps[mailStep] : undefined

  // Inbound / Outbound form state
  const [driver, setDriver] = useState<string>(() =>
    mailStep ? (mailStepState?.driver ?? MAIL_STEP_DRIVERS[mailStep][0]!) : MAIL_STEP_DRIVERS.inbound[0]!,
  )
  const [fields, setFields] = useState<Record<string, string>>(() => ({ ...(mailStepState?.fields ?? {}) }))
  const [busy, setBusy] = useState(false)
  const [testOutcome, setTestOutcome] = useState<'passed' | 'failed' | 'unavailable' | null>(null)

  // Combined AI tab state (Embedding + Reranker side-by-side / stacked)
  const [embFields, setEmbFields] = useState<Record<string, string>>(() => ({
    ...(initial?.steps.embedding.fields ?? {}),
  }))
  const [rerankFields, setRerankFields] = useState<Record<string, string>>(() => ({
    ...(initial?.steps.reranker.fields ?? {}),
  }))
  const [embTestOutcome, setEmbTestOutcome] = useState<'passed' | 'failed' | 'unavailable' | null>(null)
  const [rerankTestOutcome, setRerankTestOutcome] = useState<'passed' | 'failed' | 'unavailable' | null>(null)
  const [aiGuideFocus, setAiGuideFocus] = useState<'embedding' | 'reranker'>('embedding')

  useEffect(() => {
    if (!mailStep) return
    const current = setupState?.steps[mailStep]
    setDriver(current?.driver ?? MAIL_STEP_DRIVERS[mailStep][0]!)
    setFields({ ...(current?.fields ?? {}) })
    setTestOutcome(null)
  }, [mailStep, setupState])

  useEffect(() => {
    if (!setupState) return
    setEmbFields({ ...(setupState.steps.embedding.fields ?? {}) })
    setRerankFields({ ...(setupState.steps.reranker.fields ?? {}) })
  }, [setupState])

  const fieldSpecs = useMemo(() => {
    if (mailStep === 'inbound') return INBOUND_DRIVER_FIELDS[driver] ?? []
    if (mailStep === 'outbound') return OUTBOUND_DRIVER_FIELDS[driver] ?? []
    return []
  }, [mailStep, driver])

  const guideKey: GuideKey = useMemo(() => {
    if (mailStep) return guideKeyFor(mailStep, driver)
    return aiGuideFocus === 'embedding' ? 'aiEmbedding' : 'aiReranker'
  }, [mailStep, driver, aiGuideFocus])

  const lockedSet = new Set(mailStepState?.lockedFields ?? [])
  const secretSet = new Set(mailStepState?.configuredSecretFields ?? [])

  function tabSummaryStatus(item: WizardTab): { status: 'completed' | 'skipped' | 'pending'; envDetected: boolean } {
    if (!setupState) return { status: 'pending', envDetected: false }
    if (item === 'inbound' || item === 'outbound') {
      const s = setupState.steps[item]
      return { status: s.status, envDetected: s.envDetected }
    }
    const emb = setupState.steps.embedding
    const rer = setupState.steps.reranker
    const envDetected = emb.envDetected || rer.envDetected
    if (emb.status === 'completed' || rer.status === 'completed') return { status: 'completed', envDetected }
    if (emb.status === 'skipped' && rer.status === 'skipped') return { status: 'skipped', envDetected }
    return { status: 'pending', envDetected }
  }

  async function handleMailTest() {
    if (!mailStep) return
    setBusy(true)
    setTestOutcome(null)
    try {
      const res = await testSetupConnection({
        data: { step: mailStep, settings: { driver, fields: cleanFieldRecord(fields, mailStepState?.lockedFields ?? []) } },
      })
      setTestOutcome(res.status)
    } catch {
      setTestOutcome('failed')
    } finally {
      setBusy(false)
    }
  }

  async function handleMailSave() {
    if (!mailStep) return
    setBusy(true)
    try {
      const nextState = await saveSetupStep({
        data: { step: mailStep, settings: { driver, fields: cleanFieldRecord(fields, mailStepState?.lockedFields ?? []) } },
      })
      setSetupState(nextState)
      notify(t('common.savedSuccessfully'), 'success')
      if (activeIndex < WIZARD_TABS.length - 1) setActiveIndex(activeIndex + 1)
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  async function handleMailSkip() {
    if (!mailStep) return
    setBusy(true)
    try {
      const nextState = await skipSetupStep({ data: { step: mailStep } })
      setSetupState(nextState)
      if (activeIndex < WIZARD_TABS.length - 1) setActiveIndex(activeIndex + 1)
    } catch {
      notify(t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  async function handleAiTest(aiStep: 'embedding' | 'reranker') {
    setBusy(true)
    const aiDriver = aiStep === 'embedding' ? 'openai-compatible' : 'cohere-compatible'
    const currentFields = aiStep === 'embedding' ? embFields : rerankFields
    if (aiStep === 'embedding') setEmbTestOutcome(null)
    else setRerankTestOutcome(null)
    try {
      const res = await testSetupConnection({
        data: { step: aiStep, settings: { driver: aiDriver, fields: cleanFieldRecord(currentFields, setupState?.steps[aiStep].lockedFields ?? []) } },
      })
      if (aiStep === 'embedding') setEmbTestOutcome(res.status)
      else setRerankTestOutcome(res.status)
    } catch {
      if (aiStep === 'embedding') setEmbTestOutcome('failed')
      else setRerankTestOutcome('failed')
    } finally {
      setBusy(false)
    }
  }

  async function handleAiSave(aiStep: 'embedding' | 'reranker') {
    setBusy(true)
    const aiDriver = aiStep === 'embedding' ? 'openai-compatible' : 'cohere-compatible'
    const currentFields = aiStep === 'embedding' ? embFields : rerankFields
    try {
      const nextState = await saveSetupStep({
        data: { step: aiStep, settings: { driver: aiDriver, fields: cleanFieldRecord(currentFields, setupState?.steps[aiStep].lockedFields ?? []) } },
      })
      setSetupState(nextState)
      notify(t('common.savedSuccessfully'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  async function handleAiSkipAll() {
    setBusy(true)
    try {
      let next = setupState
      if (!next || next.steps.embedding.status === 'pending') {
        next = await skipSetupStep({ data: { step: 'embedding' } })
      }
      if (!next || next.steps.reranker.status === 'pending') {
        next = await skipSetupStep({ data: { step: 'reranker' } })
      }
      if (next) setSetupState(next)
      await navigate({ to: '/' })
    } catch {
      notify(t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://your-domain.example'
  const copyableValues = useMemo(() => {
    if (mailStep === 'inbound' && driver === 'cloudflare') {
      return [{ label: t('providers.webhookEndpoint'), value: `${origin}/webhooks/inbound/cloudflare/<connectionId>` }]
    }
    if (mailStep === 'inbound' && driver === 'resend') {
      return [{ label: t('providers.webhookEndpoint'), value: `${origin}/webhooks/inbound/resend/<connectionId>` }]
    }
    if (mailStep === 'outbound' && driver === 'resend') {
      return [{ label: t('providers.webhookEndpoint'), value: `${origin}/webhooks/events/resend/<connectionId>` }]
    }
    if ((mailStep === 'inbound' || mailStep === 'outbound') && driver === 'ses') {
      return [{ label: t('providers.webhookEndpoint'), value: `${origin}/webhooks/inbound/ses/<connectionId>` }]
    }
    if (mailStep === 'outbound' && driver === 'cloudflare') {
      return [
        { label: 'SMTP Host', value: 'smtp.mx.cloudflare.net:465' },
        { label: 'SMTP Username', value: 'api_token' },
      ]
    }
    return undefined
  }, [mailStep, driver, origin, t])

  function renderAiSectionCard(aiStep: 'embedding' | 'reranker') {
    const state = setupState?.steps[aiStep]
    const locked = new Set(state?.lockedFields ?? [])
    const secrets = new Set(state?.configuredSecretFields ?? [])
    const values = aiStep === 'embedding' ? embFields : rerankFields
    const setValues = aiStep === 'embedding' ? setEmbFields : setRerankFields
    const outcome = aiStep === 'embedding' ? embTestOutcome : rerankTestOutcome
    const focused = aiGuideFocus === aiStep

    return (
      <Card
        key={aiStep}
        onClick={() => setAiGuideFocus(aiStep)}
        className={cn(
          'transition-all',
          focused && 'ring-1 ring-primary/30 border-primary/45',
        )}
      >
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <ProviderBrandIcon driver={aiStep} size="sm" />
              <CardTitle className="text-base">{t(`setup.steps.${aiStep}.title`)}</CardTitle>
            </div>
            <div className="flex items-center gap-1.5">
              {state?.envDetected && (
                <Badge variant="success" className="gap-1">
                  <Lock className="size-3" />
                  <span>{t('setup.envAutoDetected')}</span>
                </Badge>
              )}
              {state?.status === 'completed' && (
                <Badge variant="success" className="gap-1">
                  <CheckCircle2 className="size-3" />
                  <span>{t('common.completed')}</span>
                </Badge>
              )}
            </div>
          </div>
          <CardDescription>{t(`setup.steps.${aiStep}.description`)}</CardDescription>
        </CardHeader>

        <CardContent className="space-y-3.5">
          {locked.size > 0 && (
            <Alert>
              <Lock className="size-4 text-primary" />
              <AlertDescription>{t('setup.envLockedNotice')}</AlertDescription>
            </Alert>
          )}

          {AI_STEP_FIELDS[aiStep].map((spec) => {
            const isLocked = locked.has(spec.key)
            const isSecretSet = secrets.has(spec.key)
            const fieldLabel = spec.key === 'baseUrl' ? t('settings.aiEndpoint')
              : spec.key === 'model' ? t('settings.aiModel')
              : spec.key === 'dimensions' ? t('settings.aiDimensions') : t('settings.aiApiKey')

            return (
              <div key={spec.key} className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor={`setup-${aiStep}-${spec.key}`}>
                    {fieldLabel}
                    {spec.required && <span className="text-destructive ml-0.5">*</span>}
                  </Label>
                  {isLocked ? (
                    <Badge variant="secondary" className="text-[10px] gap-1">
                      <Lock className="size-2.5" />
                      {t('common.lockedByEnv')}
                    </Badge>
                  ) : isSecretSet ? (
                    <Badge variant="success" className="text-[10px]">
                      {t('common.configured')}
                    </Badge>
                  ) : null}
                </div>
                <Input
                  id={`setup-${aiStep}-${spec.key}`}
                  type={spec.secret ? 'password' : spec.key === 'dimensions' ? 'number' : 'text'}
                  value={values[spec.key] ?? ''}
                  onFocus={() => setAiGuideFocus(aiStep)}
                  onChange={(e) => setValues((prev) => ({ ...prev, [spec.key]: e.target.value }))}
                  placeholder={isSecretSet ? t('common.leaveBlankToKeep') : spec.placeholder}
                  disabled={isLocked}
                />
              </div>
            )
          })}

          {outcome && (
            <Alert variant={outcome === 'passed' ? 'success' : outcome === 'failed' ? 'destructive' : 'warning'}>
              <AlertDescription>
                {outcome === 'passed'
                  ? t('providers.testPassed')
                  : outcome === 'failed'
                    ? t('providers.testFailed')
                    : t('providers.testUnavailable')}
              </AlertDescription>
            </Alert>
          )}
        </CardContent>

        <CardFooter className="flex-wrap justify-end gap-2 border-t pt-3.5">
          <Button type="button" variant="outline" size="sm" onClick={() => void handleAiTest(aiStep)} disabled={busy}>
            {t('providers.testConnection')}
          </Button>
          <Button type="button" size="sm" onClick={() => void handleAiSave(aiStep)} disabled={busy}>
            {t('common.save')}
          </Button>
        </CardFooter>
      </Card>
    )
  }

  return (
    <div className="min-h-screen flex flex-col bg-background bg-surface-glow" data-route="setup">
      <header className="sticky top-0 z-30 flex items-center justify-between gap-2 border-b border-border/70 bg-background/85 backdrop-blur-md px-4 sm:px-6 h-14">
        <div className="flex items-center gap-2.5 font-bold text-sm tracking-tight">
          <BrandLogo size="sm" />
          <span>{t('app.name')}</span>
          <Badge variant="default" className="hidden sm:inline-flex">
            {t('setup.progress', { current: activeIndex + 1, total: WIZARD_TABS.length })}
          </Badge>
        </div>
        <div className="flex items-center gap-1.5">
          <LanguageSwitcher />
          <ThemeSwitcher compact />
          <Button variant="outline" size="sm" asChild>
            <Link to="/">{t('setup.resumeLater')}</Link>
          </Button>
        </div>
      </header>

      <main className="mx-auto w-full max-w-6xl flex-1 px-4 sm:px-6 py-8 space-y-6 animate-page-in">
        <div className="space-y-1.5">
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight">{t('setup.title')}</h1>
          <p className="text-sm text-muted-foreground max-w-2xl leading-relaxed">{t('setup.subtitle')}</p>
        </div>

        {/* 3-Tab Visual Stepper (Inbound / Outbound / AI Search) */}
        <nav className="grid grid-cols-1 sm:grid-cols-3 gap-3" aria-label="Setup steps">
          {WIZARD_TABS.map((item, idx) => {
            const summary = tabSummaryStatus(item)
            const active = idx === activeIndex
            const completed = summary.status === 'completed'
            return (
              <button
                key={item}
                type="button"
                onClick={() => setActiveIndex(idx)}
                className={cn(
                  'flex items-center gap-3 rounded-xl border px-4 py-3 text-left transition-all duration-150 cursor-pointer',
                  active
                    ? 'border-primary/70 bg-card shadow-md shadow-primary/10 ring-1 ring-primary/20'
                    : 'border-border/80 bg-card/65 hover:bg-card hover:border-primary/30',
                )}
              >
                <span
                  className={cn(
                    'inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-xs font-bold',
                    completed
                      ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-300'
                      : active
                        ? 'bg-primary text-primary-foreground shadow-xs'
                        : 'bg-muted text-muted-foreground',
                  )}
                >
                  {completed ? <CheckCircle2 className="size-4" /> : idx + 1}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-semibold truncate">{t(`setup.steps.${item}.title`)}</div>
                  <div className="text-[11px] text-muted-foreground mt-0.5 flex items-center gap-1">
                    {summary.envDetected && <Sparkles className="size-3 text-emerald-500 shrink-0" />}
                    <span className="truncate">{t(`common.${summary.status}`)}</span>
                  </div>
                </div>
              </button>
            )
          })}
        </nav>

        <div className="grid gap-6 lg:grid-cols-12 items-start">
          {/* Left Column: Mail Provider Form OR Combined Embedding + Reranker Cards */}
          {mailStep ? (
            <Card className="lg:col-span-6">
              <CardHeader>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <ProviderBrandIcon driver={driver} size="sm" />
                    <CardTitle className="text-base">{t(`setup.steps.${mailStep}.title`)}</CardTitle>
                  </div>
                  {mailStepState?.envDetected && (
                    <Badge variant="success" className="gap-1">
                      <Lock className="size-3" />
                      <span>{t('setup.envAutoDetected')}</span>
                    </Badge>
                  )}
                </div>
                <CardDescription>{t(`setup.steps.${mailStep}.description`)}</CardDescription>
              </CardHeader>

              <CardContent className="space-y-4">
                {lockedSet.size > 0 && (
                  <Alert>
                    <Lock className="size-4 text-primary" />
                    <AlertDescription>{t('setup.envLockedNotice')}</AlertDescription>
                  </Alert>
                )}

                {/* Visual Provider Picker Grid */}
                <div className="space-y-2">
                  <Label>{t('providers.chooseProvider')}</Label>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                    {MAIL_STEP_DRIVERS[mailStep].map((d) => {
                      const selected = driver === d
                      const disabled = lockedSet.has('driver') && !selected
                      const label = t(`providers.drivers.${d as 'cloudflare' | 'resend' | 'ses' | 'smtp' | 'imap' | 'pop3'}`)
                      return (
                        <button
                          key={d}
                          type="button"
                          disabled={disabled}
                          onClick={() => {
                            if (lockedSet.has('driver')) return
                            setDriver(d)
                            setFields({})
                            setTestOutcome(null)
                          }}
                          className={cn(
                            'flex items-center gap-2.5 rounded-xl border p-2.5 text-left transition-all cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed',
                            selected
                              ? 'border-primary bg-primary/8 shadow-xs ring-1 ring-primary/25'
                              : 'border-border bg-background/70 hover:border-primary/35 hover:bg-muted/40',
                          )}
                        >
                          <ProviderBrandIcon driver={d} size="sm" />
                          <span className="text-xs font-semibold truncate">{label}</span>
                        </button>
                      )
                    })}
                  </div>
                </div>

                <div className="space-y-3.5 pt-1">
                  {fieldSpecs.map((spec) => {
                    const locked = lockedSet.has(spec.key)
                    const isSecretSet = secretSet.has(spec.key)
                    return (
                      <div key={spec.key} className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <Label htmlFor={`setup-${spec.key}`}>
                            {t(spec.labelKey)}
                            {spec.required && <span className="text-destructive ml-0.5">*</span>}
                          </Label>
                          {locked ? (
                            <Badge variant="secondary" className="text-[10px] gap-1">
                              <Lock className="size-2.5" />
                              {t('common.lockedByEnv')}
                            </Badge>
                          ) : isSecretSet ? (
                            <Badge variant="success" className="text-[10px]">
                              {t('common.configured')}
                            </Badge>
                          ) : null}
                        </div>

                        {spec.options ? (
                          <Select
                            value={fields[spec.key] ?? spec.options[0]!.value}
                            onValueChange={(val) => setFields((prev) => ({ ...prev, [spec.key]: val }))}
                            disabled={locked}
                          >
                            <SelectTrigger id={`setup-${spec.key}`}>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {spec.options.map((opt) => (
                                <SelectItem key={opt.value} value={opt.value}>
                                  {t(opt.labelKey as 'providers.fields.tlsImplicit')}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        ) : (
                          <Input
                            id={`setup-${spec.key}`}
                            type={spec.secret ? 'password' : 'text'}
                            value={fields[spec.key] ?? ''}
                            onChange={(e) => setFields((prev) => ({ ...prev, [spec.key]: e.target.value }))}
                            placeholder={isSecretSet ? t('common.leaveBlankToKeep') : spec.placeholder}
                            disabled={locked}
                          />
                        )}
                      </div>
                    )
                  })}
                </div>

                {testOutcome && (
                  <Alert variant={testOutcome === 'passed' ? 'success' : testOutcome === 'failed' ? 'destructive' : 'warning'}>
                    <AlertDescription>
                      {testOutcome === 'passed'
                        ? t('providers.testPassed')
                        : testOutcome === 'failed'
                          ? t('providers.testFailed')
                          : t('providers.testUnavailable')}
                    </AlertDescription>
                  </Alert>
                )}
              </CardContent>

              <CardFooter className="flex-wrap justify-between gap-2 border-t pt-4">
                <div className="flex items-center gap-1.5">
                  {activeIndex > 0 && (
                    <Button variant="ghost" size="sm" onClick={() => setActiveIndex(activeIndex - 1)} disabled={busy}>
                      <ArrowLeft className="size-3.5" />
                      <span>{t('common.back')}</span>
                    </Button>
                  )}
                  <Button variant="ghost" size="sm" onClick={handleMailSkip} disabled={busy}>
                    {t('common.skip')}
                  </Button>
                </div>
                <div className="flex items-center gap-2">
                  <Button variant="outline" size="sm" onClick={handleMailTest} disabled={busy}>
                    {t('providers.testConnection')}
                  </Button>
                  <Button size="sm" onClick={handleMailSave} disabled={busy}>
                    <span>{t('common.continue')}</span>
                    <ArrowRight className="size-3.5" />
                  </Button>
                </div>
              </CardFooter>
            </Card>
          ) : (
            <div className="lg:col-span-6 space-y-5">
              {renderAiSectionCard('embedding')}
              {renderAiSectionCard('reranker')}
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/80 bg-card/85 px-4 py-3">
                <div className="flex items-center gap-1.5">
                  <Button variant="ghost" size="sm" onClick={() => setActiveIndex(activeIndex - 1)} disabled={busy}>
                    <ArrowLeft className="size-3.5" />
                    <span>{t('common.back')}</span>
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => void handleAiSkipAll()} disabled={busy}>
                    {t('common.skip')}
                  </Button>
                </div>
                <Button size="sm" asChild>
                  <Link to="/">
                    <span>{t('setup.finishSetup')}</span>
                    <ArrowRight className="size-3.5" />
                  </Link>
                </Button>
              </div>
            </div>
          )}

          {/* Right Column: Guided Setup Instructions */}
          <div className="lg:col-span-6 space-y-3">
            {tab === 'ai' && (
              <div className="inline-flex rounded-xl border border-border/80 bg-muted/50 p-1 gap-1">
                {(['embedding', 'reranker'] as const).map((focusKey) => (
                  <button
                    key={focusKey}
                    type="button"
                    onClick={() => setAiGuideFocus(focusKey)}
                    className={cn(
                      'inline-flex items-center gap-2 rounded-lg px-3 py-1.5 text-xs font-semibold transition-all cursor-pointer',
                      aiGuideFocus === focusKey
                        ? 'bg-card text-foreground shadow-xs'
                        : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    <ProviderBrandIcon driver={focusKey} size="sm" />
                    <span>{t(`setup.steps.${focusKey}.title`)}</span>
                  </button>
                ))}
              </div>
            )}
            <ProviderGuidePanel guideKey={guideKey} copyableValues={copyableValues} />
          </div>
        </div>
      </main>
    </div>
  )
}
