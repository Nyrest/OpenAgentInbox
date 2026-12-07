import type { SetupState } from '@openagentinbox/shared'
import { createFileRoute, Link, redirect, useNavigate } from '@tanstack/react-router'
import { ArrowLeft, ArrowRight, CheckCircle2, Lock, Sparkles } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { BrandLogo, ProviderBrandIcon } from '@/components/brand-icons'
import { LanguageSwitcher, ThemeSwitcher } from '@/components/preference-controls'
import { ProviderFields } from '@/components/provider-fields'
import { ProviderGuidePanel } from '@/components/provider-guide-panel'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useToast } from '@/components/ui/toast'
import { cn } from '@/lib/utils'
import { MAIL_PROVIDER_DRIVERS, type GuideKey, type MailProviderDriver } from '@/lib/vendor-guides'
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

const WIZARD_TABS = ['mail', 'ai'] as const
type WizardTab = (typeof WIZARD_TABS)[number]

const AI_STEP_FIELDS: Record<'embedding' | 'reranker', {
  key: string
  required?: boolean
  placeholder?: string
  secret?: boolean
}[]> = {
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
  const setup = Route.useLoaderData()
  const initial = setup?.state ?? null
  const [setupState, setSetupState] = useState<SetupState | null>(initial)
  const [activeIndex, setActiveIndex] = useState(() => {
    if (!initial) return 0
    if (initial.steps.mail.status === 'pending') return 0
    if (initial.steps.embedding.status === 'pending' || initial.steps.reranker.status === 'pending') return 1
    return 0
  })

  const tab = WIZARD_TABS[activeIndex]!
  const mailStepState = setupState?.steps.mail
  const savedDriver = MAIL_PROVIDER_DRIVERS.find((item) => item === mailStepState?.driver)
  const [driver, setDriver] = useState<MailProviderDriver>(savedDriver ?? 'cloudflare')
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
    if (!setupState) return
    setEmbFields({ ...(setupState.steps.embedding.fields ?? {}) })
    setRerankFields({ ...(setupState.steps.reranker.fields ?? {}) })
  }, [setupState])

  const guideKey: GuideKey = tab === 'mail' ? driver : aiGuideFocus === 'embedding' ? 'aiEmbedding' : 'aiReranker'
  const driverLocked = mailStepState?.lockedFields.includes('driver') ?? false
  const lockedFields = driver === savedDriver ? mailStepState?.lockedFields ?? [] : []
  const configuredSecretFields = driver === savedDriver ? mailStepState?.configuredSecretFields ?? [] : []

  function tabSummaryStatus(item: WizardTab): { status: 'completed' | 'skipped' | 'pending'; envDetected: boolean } {
    if (!setupState) return { status: 'pending', envDetected: false }
    if (item === 'mail') {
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
    setBusy(true)
    setTestOutcome(null)
    try {
      const res = await testSetupConnection({
        data: { step: 'mail', settings: { driver, fields: cleanFieldRecord(fields, lockedFields) } },
      })
      setTestOutcome(res.status)
    } catch {
      setTestOutcome('failed')
    } finally {
      setBusy(false)
    }
  }

  async function handleMailSave() {
    setBusy(true)
    try {
      const nextState = await saveSetupStep({
        data: { step: 'mail', settings: { driver, fields: cleanFieldRecord(fields, lockedFields) } },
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
    setBusy(true)
    try {
      const nextState = await skipSetupStep({ data: { step: 'mail' } })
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
              <CardTitle>{t(`setup.steps.${aiStep}.title`)}</CardTitle>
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
                    <Badge variant="secondary" className="gap-1">
                      <Lock className="size-2.5" />
                      {t('common.lockedByEnv')}
                    </Badge>
                  ) : isSecretSet ? (
                    <Badge variant="success">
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
    <div className="min-h-screen flex flex-col bg-background" data-route="setup">
      <header className="sticky top-0 z-30 flex items-center justify-between gap-2 border-b bg-background/90 backdrop-blur-md px-4 sm:px-6 h-14">
        <div className="flex items-center gap-2.5 font-semibold text-sm">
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
          <h1 className="text-2xl sm:text-3xl">{t('setup.title')}</h1>
          <p className="text-sm text-muted-foreground max-w-2xl leading-relaxed">{t('setup.subtitle')}</p>
        </div>

        <nav className="grid grid-cols-1 sm:grid-cols-2 gap-3" aria-label={t('setup.stepperLabel')}>
          {WIZARD_TABS.map((item, idx) => {
            const summary = tabSummaryStatus(item)
            const active = idx === activeIndex
            const completed = summary.status === 'completed'
            return (
              <button
                key={item}
                type="button"
                aria-current={active ? 'step' : undefined}
                onClick={() => setActiveIndex(idx)}
                disabled={busy}
                className={cn(
                  'flex items-center gap-3 rounded-lg border px-4 py-3 text-left transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  active ? 'border-primary/50 bg-card shadow-xs' : 'bg-card/60 hover:bg-card',
                )}
              >
                <span
                  className={cn(
                    'inline-flex size-7 shrink-0 items-center justify-center rounded-md text-xs font-semibold',
                    completed
                      ? 'bg-success-soft text-success-soft-foreground'
                      : active
                        ? 'bg-primary text-primary-foreground'
                        : 'bg-muted text-muted-foreground',
                  )}
                >
                  {completed ? <CheckCircle2 className="size-4" /> : idx + 1}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium truncate">{t(`setup.steps.${item}.title`)}</div>
                  <div className="text-2xs text-muted-foreground mt-0.5 flex items-center gap-1">
                    {summary.envDetected && <Sparkles className="size-3 text-success shrink-0" />}
                    <span className="truncate">{t(`common.${summary.status}`)}</span>
                  </div>
                </div>
              </button>
            )
          })}
        </nav>

        <div className="grid gap-6 lg:grid-cols-12 items-start">
          {/* Left Column: Mail Provider Form OR Combined Embedding + Reranker Cards */}
          {tab === 'mail' ? (
            <Card className="lg:col-span-6">
              <CardHeader>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <ProviderBrandIcon driver={driver} size="sm" />
                    <CardTitle>{t('setup.steps.mail.title')}</CardTitle>
                  </div>
                  {mailStepState?.envDetected && (
                    <Badge variant="success" className="gap-1">
                      <Lock className="size-3" />
                      <span>{t('setup.envAutoDetected')}</span>
                    </Badge>
                  )}
                </div>
                <CardDescription>{t('setup.steps.mail.description')}</CardDescription>
              </CardHeader>

              <CardContent className="space-y-4">
                {(driverLocked || lockedFields.length > 0) && (
                  <Alert>
                    <Lock className="size-4 text-primary" />
                    <AlertDescription>{t('setup.envLockedNotice')}</AlertDescription>
                  </Alert>
                )}

                {/* Visual Provider Picker Grid */}
                <div className="space-y-2">
                  <Label>{t('providers.chooseProvider')}</Label>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                    {MAIL_PROVIDER_DRIVERS.map((d) => {
                      const selected = driver === d
                      const disabled = busy || (driverLocked && !selected)
                      const label = t(`providers.drivers.${d}`)
                      return (
                        <button
                          key={d}
                          type="button"
                          disabled={disabled}
                          onClick={() => {
                            if (driverLocked || selected) return
                            setDriver(d)
                            setFields(d === savedDriver ? { ...mailStepState?.fields } : {})
                            setTestOutcome(null)
                          }}
                          aria-pressed={selected}
                          className={cn(
                            'flex items-center gap-2.5 rounded-lg border p-2.5 text-left transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                            selected ? 'border-primary/50 bg-accent/60' : 'bg-card hover:bg-muted',
                          )}
                        >
                          <ProviderBrandIcon driver={d} size="sm" />
                          <span className="text-xs font-medium truncate">{label}</span>
                        </button>
                      )
                    })}
                  </div>
                </div>

                <ProviderFields
                  key={driver}
                  driver={driver}
                  values={fields}
                  idPrefix="setup-mail"
                  onChange={(key, value) => {
                    setFields((previous) => ({ ...previous, [key]: value }))
                    setTestOutcome(null)
                  }}
                  lockedFields={lockedFields}
                  configuredSecretFields={configuredSecretFields}
                  disabled={busy}
                />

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
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-border/80 bg-card card-elevated px-4 py-3">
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
              <div className="inline-flex rounded-lg bg-muted p-1 gap-1">
                {(['embedding', 'reranker'] as const).map((focusKey) => (
                  <button
                    key={focusKey}
                    type="button"
                    aria-pressed={aiGuideFocus === focusKey}
                    onClick={() => setAiGuideFocus(focusKey)}
                    className={cn(
                      'inline-flex items-center gap-2 rounded-md px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      aiGuideFocus === focusKey
                        ? 'bg-card text-foreground ring-1 ring-border/75 font-semibold'
                        : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    <ProviderBrandIcon driver={focusKey} size="sm" />
                    <span>{t(`setup.steps.${focusKey}.title`)}</span>
                  </button>
                ))}
              </div>
            )}
            <ProviderGuidePanel guideKey={guideKey} />
          </div>
        </div>
      </main>
    </div>
  )
}
