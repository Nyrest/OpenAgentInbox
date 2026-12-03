import { SETUP_STEPS, type SetupState, type SetupStep } from '@openagentinbox/shared'
import { createFileRoute, Link, redirect } from '@tanstack/react-router'
import { ArrowLeft, ArrowRight, CheckCircle2, Lock, Mail, Sparkles } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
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

const STEP_DRIVERS: Record<SetupStep, readonly string[]> = {
  inbound: ['cloudflare', 'resend', 'ses', 'imap', 'pop3'],
  outbound: ['cloudflare', 'resend', 'ses', 'smtp'],
  embedding: ['openai-compatible'],
  reranker: ['cohere-compatible'],
}

const AI_STEP_FIELDS: ProviderFieldSpec[] = [
  { key: 'baseUrl', labelKey: 'providers.fields.host', required: true, placeholder: 'https://api.openai.com/v1' },
  { key: 'model', labelKey: 'providers.fields.username', required: true, placeholder: 'text-embedding-3-small' },
  { key: 'apiKey', labelKey: 'providers.fields.apiKey', secret: true },
]

function SetupWizardPage() {
  const { t } = useTranslation()
  const { notify } = useToast()
  const initial = Route.useLoaderData()
  const [setupState, setSetupState] = useState<SetupState | null>(initial)
  const [activeIndex, setActiveIndex] = useState(() => {
    if (!initial) return 0
    const pendingIdx = SETUP_STEPS.findIndex((step) => initial.steps[step].status === 'pending')
    return pendingIdx >= 0 ? pendingIdx : 0
  })

  const step = SETUP_STEPS[activeIndex]!
  const stepState = setupState?.steps[step]

  const [driver, setDriver] = useState<string>(() => stepState?.driver ?? STEP_DRIVERS[step][0]!)
  const [fields, setFields] = useState<Record<string, string>>(() => ({ ...(stepState?.fields ?? {}) }))
  const [busy, setBusy] = useState(false)
  const [testOutcome, setTestOutcome] = useState<'passed' | 'failed' | 'unavailable' | null>(null)

  useEffect(() => {
    const current = setupState?.steps[step]
    setDriver(current?.driver ?? STEP_DRIVERS[step][0]!)
    setFields({ ...(current?.fields ?? {}) })
    setTestOutcome(null)
  }, [step, setupState])

  const fieldSpecs = useMemo(() => {
    if (step === 'inbound') return INBOUND_DRIVER_FIELDS[driver] ?? []
    if (step === 'outbound') return OUTBOUND_DRIVER_FIELDS[driver] ?? []
    return AI_STEP_FIELDS
  }, [step, driver])

  const guideKey: GuideKey = useMemo(() => {
    if (step === 'inbound' || step === 'outbound') return guideKeyFor(step, driver)
    return step === 'embedding' ? 'aiEmbedding' : 'aiReranker'
  }, [step, driver])

  const lockedSet = new Set(stepState?.lockedFields ?? [])
  const secretSet = new Set(stepState?.configuredSecretFields ?? [])

  function cleanedFields() {
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(fields)) {
      if (v.trim() !== '') out[k] = v.trim()
    }
    return out
  }

  async function handleTest() {
    setBusy(true)
    setTestOutcome(null)
    try {
      const res = await testSetupConnection({ data: { step, settings: { driver, fields: cleanedFields() } } })
      setTestOutcome(res.status)
    } catch {
      setTestOutcome('failed')
    } finally {
      setBusy(false)
    }
  }

  async function handleSave() {
    setBusy(true)
    try {
      const nextState = await saveSetupStep({ data: { step, settings: { driver, fields: cleanedFields() } } })
      setSetupState(nextState)
      notify(t('common.savedSuccessfully'), 'success')
      if (activeIndex < SETUP_STEPS.length - 1) setActiveIndex(activeIndex + 1)
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  async function handleSkip() {
    setBusy(true)
    try {
      const nextState = await skipSetupStep({ data: { step } })
      setSetupState(nextState)
      if (activeIndex < SETUP_STEPS.length - 1) setActiveIndex(activeIndex + 1)
    } catch {
      notify(t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://your-domain.example'
  const copyableValues = useMemo(() => {
    if (step === 'inbound' && driver === 'cloudflare') {
      return [{ label: t('providers.webhookEndpoint'), value: `${origin}/webhooks/inbound/cloudflare/<connectionId>` }]
    }
    if (step === 'inbound' && driver === 'resend') {
      return [{ label: t('providers.webhookEndpoint'), value: `${origin}/webhooks/inbound/resend/<connectionId>` }]
    }
    if (step === 'outbound' && driver === 'resend') {
      return [{ label: t('providers.webhookEndpoint'), value: `${origin}/webhooks/events/resend/<connectionId>` }]
    }
    if ((step === 'inbound' || step === 'outbound') && driver === 'ses') {
      return [{ label: t('providers.webhookEndpoint'), value: `${origin}/webhooks/inbound/ses/<connectionId>` }]
    }
    if (step === 'outbound' && driver === 'cloudflare') {
      return [
        { label: 'SMTP Host', value: 'smtp.mx.cloudflare.net:465' },
        { label: 'SMTP Username', value: 'api_token' },
      ]
    }
    return undefined
  }, [step, driver, origin, t])

  return (
    <div className="min-h-screen flex flex-col bg-background" data-route="setup">
      <header className="sticky top-0 z-30 flex items-center justify-between gap-2 border-b bg-background/95 backdrop-blur px-4 sm:px-6 h-14">
        <div className="flex items-center gap-2 font-semibold text-sm tracking-tight">
          <div className="flex size-7 items-center justify-center rounded-md bg-primary text-primary-foreground">
            <Mail className="size-4" />
          </div>
          <span>{t('app.name')}</span>
          <Badge variant="outline" className="hidden sm:inline-flex text-[11px]">
            {t('setup.progress', { current: activeIndex + 1, total: SETUP_STEPS.length })}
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

      <main className="mx-auto w-full max-w-6xl flex-1 px-4 sm:px-6 py-8 space-y-6">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight">{t('setup.title')}</h1>
          <p className="text-sm text-muted-foreground max-w-2xl">{t('setup.subtitle')}</p>
        </div>

        {/* Stepper bar */}
        <nav className="grid grid-cols-2 lg:grid-cols-4 gap-2" aria-label="Setup steps">
          {SETUP_STEPS.map((item, idx) => {
            const state = setupState?.steps[item]
            const active = idx === activeIndex
            return (
              <button
                key={item}
                type="button"
                onClick={() => setActiveIndex(idx)}
                className={`flex items-center justify-between gap-2 rounded-lg border px-3.5 py-2.5 text-left transition-colors cursor-pointer ${
                  active ? 'border-primary bg-card shadow-2xs' : 'bg-card/50 hover:bg-card'
                }`}
              >
                <div className="min-w-0">
                  <div className="text-xs font-medium truncate">{t(`setup.steps.${item}.title`)}</div>
                  <div className="text-[11px] text-muted-foreground mt-0.5 flex items-center gap-1">
                    {state?.envDetected && <Sparkles className="size-3 text-emerald-600 dark:text-emerald-400" />}
                    <span>{t(`common.${state?.status ?? 'pending'}`)}</span>
                  </div>
                </div>
                {state?.status === 'completed' && (
                  <CheckCircle2 className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                )}
              </button>
            )
          })}
        </nav>

        <div className="grid gap-6 lg:grid-cols-12 items-start">
          {/* Configuration Form */}
          <Card className="lg:col-span-6">
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <CardTitle className="text-base">{t(`setup.steps.${step}.title`)}</CardTitle>
                {stepState?.envDetected && (
                  <Badge variant="success" className="gap-1">
                    <Lock className="size-3" />
                    <span>{t('setup.envAutoDetected')}</span>
                  </Badge>
                )}
              </div>
              <CardDescription>{t(`setup.steps.${step}.description`)}</CardDescription>
            </CardHeader>

            <CardContent className="space-y-4">
              {lockedSet.size > 0 && (
                <Alert>
                  <Lock className="size-4" />
                  <AlertDescription>{t('setup.envLockedNotice')}</AlertDescription>
                </Alert>
              )}

              <div className="space-y-1.5">
                <Label>{t('providers.driver')}</Label>
                <Select
                  value={driver}
                  onValueChange={(next) => {
                    setDriver(next)
                    setFields({})
                    setTestOutcome(null)
                  }}
                  disabled={lockedSet.has('driver')}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {STEP_DRIVERS[step].map((d) => (
                      <SelectItem key={d} value={d}>
                        {step === 'inbound' || step === 'outbound'
                          ? t(`providers.drivers.${d as 'cloudflare' | 'resend' | 'ses' | 'smtp' | 'imap' | 'pop3'}`)
                          : d}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {fieldSpecs.map((spec) => {
                const locked = lockedSet.has(spec.key)
                const isSecretSet = secretSet.has(spec.key)
                const fieldLabel =
                  step === 'embedding' || step === 'reranker'
                    ? spec.key === 'baseUrl'
                      ? t('settings.aiEndpoint')
                      : spec.key === 'model'
                        ? t('settings.aiModel')
                        : t('settings.aiApiKey')
                    : t(spec.labelKey)

                return (
                  <div key={spec.key} className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <Label htmlFor={`setup-${spec.key}`}>
                        {fieldLabel}
                        {spec.required && <span className="text-destructive ml-0.5">*</span>}
                      </Label>
                      {locked ? (
                        <Badge variant="secondary" className="text-[10px] gap-1">
                          <Lock className="size-2.5" />
                          {t('common.lockedByEnv')}
                        </Badge>
                      ) : isSecretSet ? (
                        <Badge variant="outline" className="text-[10px]">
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
              <div className="flex items-center gap-2">
                {activeIndex > 0 && (
                  <Button variant="ghost" size="sm" onClick={() => setActiveIndex(activeIndex - 1)} disabled={busy}>
                    <ArrowLeft className="size-3.5" />
                    <span>{t('common.back')}</span>
                  </Button>
                )}
                <Button variant="ghost" size="sm" onClick={handleSkip} disabled={busy}>
                  {t('common.skip')}
                </Button>
              </div>
              <div className="flex items-center gap-2">
                <Button variant="outline" size="sm" onClick={handleTest} disabled={busy}>
                  {t('providers.testConnection')}
                </Button>
                <Button size="sm" onClick={handleSave} disabled={busy}>
                  <span>{activeIndex === SETUP_STEPS.length - 1 ? t('common.save') : t('common.continue')}</span>
                  <ArrowRight className="size-3.5" />
                </Button>
              </div>
            </CardFooter>
          </Card>

          {/* Guided Setup Instructions */}
          <div className="lg:col-span-6">
            <ProviderGuidePanel guideKey={guideKey} copyableValues={copyableValues} />
          </div>
        </div>
      </main>
    </div>
  )
}
