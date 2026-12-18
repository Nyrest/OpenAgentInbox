import { AI_PROVIDER_PRESETS, resolveAIProviderEndpoint } from '@openagentinbox/core/ai-provider-presets'
import { useQueryClient } from '@tanstack/react-query'
import { RefreshCw } from 'lucide-react'
import { useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ProviderBrandIcon } from '@/components/brand-icons'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useToast } from '@/components/ui/toast'
import { discoverAIModels, removeAIProvider, saveAIModel, testAIModel, type listAIProviders } from '@/server/search.functions'

type Config = Awaited<ReturnType<typeof listAIProviders>>[number]
const protocols = ['systemone', 'openai', 'gemini'] as const
type Driver = typeof protocols[number]
type Selection = { driver: Driver; model: string; touched: boolean; baseUrl: string; apiKey: string }
type Catalog = { models: string[]; needsKey: boolean }

export function selectProtocol(driver: Driver, previous?: Selection, config?: Config): Selection {
  const saved = config?.driver === driver ? config : undefined
  const touched = previous?.touched ?? false
  return {
    driver, touched, apiKey: '',
    baseUrl: saved?.endpoint ?? '',
    model: touched && previous ? previous.model : saved?.model ?? AI_PROVIDER_PRESETS[driver].kinds.decision!.model,
  }
}

export function matchesStoredKey(value: Selection, config?: Config) {
  if (!config?.hasApiKey || value.driver !== config.driver) return false
  const url = value.baseUrl.trim()
  if (!url) return config.endpoint === null
  try {
    return resolveAIProviderEndpoint('decision', value.driver, url) === config.endpoint
  } catch {
    return false
  }
}

export function DecisionFields({ value, change, catalog, refresh, discovering, stored }: {
  value: Selection; change: (value: Selection) => void; catalog: Catalog
  refresh: () => void; discovering: boolean; stored: boolean
}) {
  const { t } = useTranslation()
  const id = useId()
  const { driver, baseUrl, apiKey, model } = value
  return <>
    <div className="space-y-1.5">
      <Label htmlFor={id + '-url'}>{t('settings.decisionBaseUrl')}</Label>
      <Input id={id + '-url'} type="url" autoComplete="off" spellCheck={false} value={baseUrl}
        placeholder={AI_PROVIDER_PRESETS[driver].baseUrl ?? undefined} aria-describedby={id + '-help'}
        onChange={e => change({ ...value, baseUrl: e.target.value, apiKey: '' })} />
      <p id={id + '-help'} className="text-xs text-muted-foreground">{t('settings.decisionBaseHint')}</p>
    </div>
    <div className="space-y-1.5">
      <Label htmlFor={id + '-key'}>{t('settings.aiApiKey')}</Label>
      <Input id={id + '-key'} type="password" required={!stored} autoComplete="new-password" spellCheck={false} value={apiKey}
        placeholder={stored ? t('common.leaveBlankToKeep') : undefined}
        onChange={e => change({ ...value, apiKey: e.target.value })} />
    </div>
    <div className="space-y-1.5">
      <Label htmlFor={id + '-model'}>{t('settings.aiModel')}</Label>
      <div className="flex gap-2">
        <Input id={id + '-model'} list={id + '-models'} autoComplete="off" spellCheck={false} value={model}
          required aria-describedby={catalog.needsKey ? id + '-hint' : undefined}
          onChange={e => change({ ...value, model: e.target.value, touched: true })} />
        <datalist id={id + '-models'}>{catalog.models.map(name => <option key={name} value={name} />)}</datalist>
        <Button variant="outline" size="icon" loading={discovering} onClick={refresh} aria-label={t('settings.decisionRefresh')}><RefreshCw /></Button>
      </div>
      {catalog.needsKey && <p id={id + '-hint'} className="text-xs text-muted-foreground">{t('settings.decisionNeedsKey')}</p>}
    </div>
  </>
}

const empty: Catalog = { models: [], needsKey: false }
export function DecisionModelSettings({ config }: { config?: Config }) {
  const { t, i18n } = useTranslation()
  const client = useQueryClient()
  const { notify } = useToast()
  const [value, setValue] = useState(() => selectProtocol(config?.driver === 'gemini' || config?.driver === 'openai' ? config.driver : 'systemone', undefined, config))
  const [catalog, setCatalog] = useState(empty)
  const [revision, refresh] = useState(0)
  const [discovering, setDiscovering] = useState(false)
  const [busy, setBusy] = useState<'save' | 'test' | 'remove' | null>(null)
  const [result, setResult] = useState<Awaited<ReturnType<typeof testAIModel>>>()
  const { driver, model } = value
  const baseUrl = value.baseUrl.trim() || undefined
  const apiKey = value.apiKey.trim() || undefined
  const stored = matchesStoredKey(value, config)

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setCatalog(empty)
    setDiscovering(false)
    if (baseUrl && !URL.canParse(baseUrl)) return
    const timer = setTimeout(async () => {
      setDiscovering(true)
      try {
        const response = await discoverAIModels({ signal, data: { kind: 'decision', provider: driver, baseUrl, apiKey } })
        if (!signal.aborted && !Array.isArray(response)) setCatalog(response)
      } catch {
        // Discovery is optional. A model ID can always be entered manually.
      } finally {
        if (!signal.aborted) setDiscovering(false)
      }
    }, 500)
    return () => { clearTimeout(timer); controller.abort() }
  }, [driver, baseUrl, apiKey, revision])

  function change(next: Selection) {
    setResult(undefined)
    setValue(next)
  }

  async function run(action: 'test' | 'save' | 'remove') {
    if (busy || (action === 'remove' && (!config || !window.confirm(t('settings.decisionRemove'))))) return
    setBusy(action)
    setResult(undefined)
    const data = { kind: 'decision' as const, provider: driver, baseUrl, apiKey, model: model.trim() }
    try {
      if (action === 'test') {
        setResult(await testAIModel({ data }))
        return
      }
      if (action === 'remove' && config) await removeAIProvider({ data: { configId: config.id } })
      else await saveAIModel({ data })
      setValue({ ...value, apiKey: '' })
      void client.invalidateQueries({ queryKey: ['ai-providers'] })
      void client.invalidateQueries({ queryKey: ['decision-available'] })
      notify(t(action === 'save' ? 'common.savedSuccessfully' : 'common.deletedSuccessfully'), 'success')
    } catch {
      notify(t(action === 'test' ? 'providers.testFailed' : 'common.unexpectedError'), 'error')
    } finally {
      setBusy(null)
    }
  }

  return <Card>
    <CardHeader className="flex-row items-center gap-3 space-y-0 border-b border-border/70 pb-4">
      <ProviderBrandIcon driver={driver} />
      <CardTitle>{t('settings.decisionTitle')}</CardTitle>
    </CardHeader>
    <CardContent className="pt-5">
      <form onSubmit={e => { e.preventDefault(); void run('save') }}>
        <fieldset disabled={!!busy} className="min-w-0 max-w-lg space-y-3.5">
          <fieldset className="min-w-0 space-y-1.5">
            <legend className="text-sm font-medium">{t('settings.decisionProtocol')}</legend>
            <div className="inline-flex flex-wrap gap-1 rounded-xl border bg-muted p-1">
              {protocols.map(key => <Button key={key} variant="ghost" size="sm"
                aria-pressed={key === driver} className="aria-pressed:bg-card aria-pressed:text-foreground aria-pressed:shadow-sm"
                onClick={() => { if (driver !== key) change(selectProtocol(key, value, config)) }}>{AI_PROVIDER_PRESETS[key].name}</Button>)}
            </div>
          </fieldset>
          <DecisionFields value={value} change={change} catalog={catalog} stored={stored}
            discovering={discovering} refresh={() => refresh(n => n + 1)} />
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button variant="outline" size="sm" loading={busy === 'test'}
              onClick={e => { if (e.currentTarget.form?.reportValidity()) void run('test') }}>{t('settings.testModel')}</Button>
            <Button type="submit" size="sm" loading={busy === 'save'}>{t('settings.saveModel')}</Button>
            {config && <Button variant="ghost" size="sm" className="text-destructive hover:text-destructive"
              loading={busy === 'remove'} onClick={() => void run('remove')}>{t('settings.removeModel')}</Button>}
          </div>
          {result && <p role="status" className={result.ok ? 'text-sm' : 'text-sm text-destructive'}>
            {result.ok && result.probability != null && result.latencyMs != null ? t('settings.decisionWorking', {
              probability: result.probability.toLocaleString(i18n.language, { style: 'percent' }),
              latency: result.latencyMs.toLocaleString(i18n.language),
            }) : result.error ? t(`settings.decisionErrors.${result.error}`) : t('providers.testFailed')}
          </p>}
        </fieldset>
      </form>
    </CardContent>
  </Card>
}
