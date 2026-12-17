import type { DomainSetupView } from '@openagentinbox/core'
import type { SetupState } from '@openagentinbox/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { ArrowLeft, ArrowRight, CheckCircle2, Loader2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { BrandLogo, ProviderBrandIcon } from '@/components/brand-icons'
import { MailOnboardingFlow } from '@/components/mail-onboarding'
import { LanguageSwitcher, ThemeSwitcher } from '@/components/preference-controls'
import { ProviderGuidePanel } from '@/components/provider-guide-panel'
import { PublicAddressWarning, useSetupEnvironment } from '@/components/provider-setup'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useToast } from '@/components/ui/toast'
import { cn } from '@/lib/utils'
import { requireAdmin, requireSession } from '@/lib/queries/session'
import { domainSummariesOptions } from '@/lib/queries/mail'
import { getSetupState, saveSetupStep, skipSetupStep, testSetupConnection } from '@/server/setup.functions'

export const Route = createFileRoute('/setup')({
  beforeLoad: async ({ context }) => {
    const session = await requireSession(context.queryClient)
    requireAdmin(session.user.role)
    return { session }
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

const WIZARD_TABS = ['email', 'ai'] as const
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

function cleanFieldRecord(values: Record<string, string>) {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(values)) {
    if (v.trim() !== '') out[k] = v.trim()
  }
  return out
}

function SetupWizardPage() {
  const { t } = useTranslation()
  const { notify } = useToast()
  const navigate = useNavigate()
  const { session } = Route.useRouteContext()
  const queryClient = useQueryClient()
  const setup = Route.useLoaderData()
  const initial = setup?.state ?? null
  const [setupState, setSetupState] = useState<SetupState | null>(initial)
  const [activeIndex, setActiveIndex] = useState(() => {
    if (!initial) return 0
    if (initial.steps.domain.status === 'pending' && initial.steps.mail.status !== 'skipped') return 0
    if (initial.steps.embedding.status === 'pending' || initial.steps.reranker.status === 'pending') return 1
    return 0
  })

  const tab = WIZARD_TABS[activeIndex]!
  const organizationId = setupState?.organizationId ?? null
  const [addingAnotherDomain, setAddingAnotherDomain] = useState(false)
  const [finishedDomainName, setFinishedDomainName] = useState<string | null>(null)
  const [emailSkipped, setEmailSkipped] = useState(false)
  const [pending, setPending] = useState<string | null>(null)
  const busy = pending !== null
  const environment = useSetupEnvironment(organizationId)
  const domainSummaries = useQuery({
    ...domainSummariesOptions(organizationId),
    refetchOnWindowFocus: false,
  })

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

  const guideKey = aiGuideFocus === 'embedding' ? 'aiEmbedding' : 'aiReranker'

  function tabSummaryStatus(item: WizardTab): 'completed' | 'skipped' | 'pending' {
    if (!setupState) return 'pending'
    if (item === 'email') {
      if (finishedDomainName || setupState.steps.domain.status === 'completed') return 'completed'
      return emailSkipped || setupState.steps.mail.status === 'skipped' ? 'skipped' : 'pending'
    }
    const emb = setupState.steps.embedding
    const rer = setupState.steps.reranker
    if (emb.status === 'completed' || rer.status === 'completed') return 'completed'
    if (emb.status === 'skipped' && rer.status === 'skipped') return 'skipped'
    return 'pending'
  }

  function openStep(index: number) {
    setActiveIndex(index)
    if (index === 0 && organizationId) void queryClient.prefetchQuery(domainSummariesOptions(organizationId))
  }

  async function handleEmailSkip() {
    setPending('skip')
    try {
      const nextState = await skipSetupStep({ data: { step: 'mail' } })
      setSetupState(nextState)
      setEmailSkipped(true)
      setAddingAnotherDomain(false)
      setActiveIndex(1)
    } catch {
      notify(t('common.unexpectedError'), 'error')
    } finally {
      setPending(null)
    }
  }

  async function handleEmailFinished(view?: DomainSetupView) {
    setPending('finish')
    setAddingAnotherDomain(false)
    if (view?.ready) setFinishedDomainName(view.domain.name)
    void queryClient.invalidateQueries({ queryKey: ['domains', organizationId] })
    void queryClient.invalidateQueries({ queryKey: ['providers', organizationId] })
    try {
      const [{ state }] = await Promise.all([getSetupState(), domainSummaries.refetch()])
      setSetupState(state)
    } catch {
      notify(t('common.unexpectedError'), 'error')
    } finally {
      if (!view?.ready) setActiveIndex(1)
      setPending(null)
    }
  }

  function renderEmailStep() {
    const domains = domainSummaries.data ?? []
    const readyDomain = domains.find((domain) => domain.setupReady)
    const readyDomainName = finishedDomainName ?? readyDomain?.name
    const showSummary = !addingAnotherDomain && (Boolean(finishedDomainName) || setupState?.steps.domain.status === 'completed')
    const resumeDomain = addingAnotherDomain ? undefined : domains.find((domain) => domain.receiving || domain.sending)

    return (
      <div className="space-y-3">
        {!organizationId || (showSummary && !readyDomainName && domainSummaries.isError) ? (
          <Alert variant="destructive">
            <AlertDescription>{t('common.unexpectedError')}</AlertDescription>
            {organizationId && (
              <Button variant="outline" size="sm" className="col-start-2 mt-1 justify-self-start" onClick={() => void domainSummaries.refetch()}
                disabled={domainSummaries.isFetching}>
                {t('common.retry')}
              </Button>
            )}
          </Alert>
        ) : showSummary && readyDomainName ? (
          <Card>
            <CardContent className="flex items-center gap-2 pt-5 text-sm font-semibold">
              <CheckCircle2 className="size-4 shrink-0 text-success" aria-hidden="true" />
              <h2 className="min-w-0 break-words">{t('onboarding.domainReady', { domain: readyDomainName })}</h2>
            </CardContent>
            <CardFooter className="flex-wrap justify-between gap-2 border-t pt-4">
              <Button variant="outline" size="sm" onClick={() => setAddingAnotherDomain(true)} disabled={busy}>
                {t('onboarding.addAnotherDomain')}
              </Button>
              <Button size="sm" onClick={() => setActiveIndex(1)} disabled={busy}>
                {t('common.continue')}
                <ArrowRight className="size-3.5" />
              </Button>
            </CardFooter>
          </Card>
        ) : domainSummaries.isPending ? (
          <Card>
            <CardContent className="flex items-center gap-2 pt-5 text-sm text-muted-foreground" role="status">
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
              {t('common.loading')}
            </CardContent>
          </Card>
        ) : (
          <MailOnboardingFlow
            organizationId={organizationId}
            variant="page"
            initialDomain={resumeDomain}
            onChanged={() => void queryClient.invalidateQueries({ queryKey: domainSummariesOptions(organizationId).queryKey })}
            onFinished={handleEmailFinished}
          />
        )}
        <Button variant="ghost" size="sm" onClick={() => void handleEmailSkip()} loading={pending === 'skip'} disabled={busy}>
          {t('common.skip')}
        </Button>
      </div>
    )
  }

  async function handleAiTest(aiStep: 'embedding' | 'reranker') {
    setPending('test-' + aiStep)
    const aiDriver = aiStep === 'embedding' ? 'openai-compatible' : 'cohere-compatible'
    const currentFields = aiStep === 'embedding' ? embFields : rerankFields
    if (aiStep === 'embedding') setEmbTestOutcome(null)
    else setRerankTestOutcome(null)
    try {
      const res = await testSetupConnection({
        data: { step: aiStep, settings: { driver: aiDriver, fields: cleanFieldRecord(currentFields) } },
      })
      if (aiStep === 'embedding') setEmbTestOutcome(res.status)
      else setRerankTestOutcome(res.status)
    } catch {
      if (aiStep === 'embedding') setEmbTestOutcome('failed')
      else setRerankTestOutcome('failed')
    } finally {
      setPending(null)
    }
  }

  async function handleAiSave(aiStep: 'embedding' | 'reranker') {
    setPending('save-' + aiStep)
    const aiDriver = aiStep === 'embedding' ? 'openai-compatible' : 'cohere-compatible'
    const currentFields = aiStep === 'embedding' ? embFields : rerankFields
    try {
      const nextState = await saveSetupStep({
        data: { step: aiStep, settings: { driver: aiDriver, fields: cleanFieldRecord(currentFields) } },
      })
      setSetupState(nextState)
      void queryClient.invalidateQueries({ queryKey: ['ai-providers'] })
      void queryClient.invalidateQueries({ queryKey: ['search-index-status'] })
      notify(t('common.savedSuccessfully'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setPending(null)
    }
  }

  async function handleAiSkipAll() {
    setPending('skipAi')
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
      setPending(null)
    }
  }

  function renderAiSectionCard(aiStep: 'embedding' | 'reranker') {
    const state = setupState?.steps[aiStep]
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
          {AI_STEP_FIELDS[aiStep].map((spec) => {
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
                  {isSecretSet && (
                    <Badge variant="success">
                      {t('common.configured')}
                    </Badge>
                  )}
                </div>
                <Input
                  id={`setup-${aiStep}-${spec.key}`}
                  type={spec.secret ? 'password' : spec.key === 'dimensions' ? 'number' : 'text'}
                  value={values[spec.key] ?? ''}
                  onFocus={() => setAiGuideFocus(aiStep)}
                  onChange={(e) => setValues((prev) => ({ ...prev, [spec.key]: e.target.value }))}
                  placeholder={isSecretSet ? t('common.leaveBlankToKeep') : spec.placeholder}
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
          <Button type="button" variant="outline" size="sm" onClick={() => void handleAiTest(aiStep)} loading={pending === 'test-' + aiStep} disabled={busy}>
            {t('providers.testConnection')}
          </Button>
          <Button type="button" size="sm" onClick={() => void handleAiSave(aiStep)} loading={pending === 'save-' + aiStep} disabled={busy}>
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
          <span className="hidden whitespace-nowrap sm:inline">{t('app.name')}</span>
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

        {environment.data?.publicOriginProblem && (
          <PublicAddressWarning
            problem={environment.data.publicOriginProblem}
            origin={environment.data.publicOrigin}
            isPlatformAdmin={Boolean(session.user.role?.split(',').includes('admin'))}
          />
        )}

        <nav className="grid grid-cols-1 sm:grid-cols-2 gap-3" aria-label={t('setup.stepperLabel')}>
          {WIZARD_TABS.map((item, idx) => {
            const status = tabSummaryStatus(item)
            const active = idx === activeIndex
            const completed = status === 'completed'
            return (
              <button
                key={item}
                type="button"
                aria-current={active ? 'step' : undefined}
                onClick={() => void openStep(idx)}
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
                    <span className="truncate">{t(`common.${status}`)}</span>
                  </div>
                </div>
              </button>
            )
          })}
        </nav>

        {tab === 'email' ? renderEmailStep() : (
          <div className="grid gap-6 lg:grid-cols-12 items-start">
            <div className="lg:col-span-6 space-y-5">
              {renderAiSectionCard('embedding')}
              {renderAiSectionCard('reranker')}
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-border/80 bg-card card-elevated px-4 py-3">
                <div className="flex items-center gap-1.5">
                  <Button variant="ghost" size="sm" onClick={() => void openStep(0)} disabled={busy}>
                    <ArrowLeft className="size-3.5" />
                    <span>{t('common.back')}</span>
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => void handleAiSkipAll()} loading={pending === 'skipAi'} disabled={busy}>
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

            <div className="lg:col-span-6 space-y-3">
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
              <ProviderGuidePanel guideKey={guideKey} />
            </div>
          </div>
        )}
      </main>
    </div>
  )
}
