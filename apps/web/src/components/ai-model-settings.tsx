import {
  AI_PROVIDER_PRESETS, aiProviderPresetIds, getAIProviderBaseUrl, resolveAIProviderEndpoint,
  type AICustomDriver, type AIProviderId, type AIProviderKind,
} from '@openagentinbox/core/ai-provider-presets'
import { useQueryClient } from '@tanstack/react-query'
import { Loader2, Lock } from 'lucide-react'
import { useEffect, useId, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { ProviderBrandIcon, ProviderMark } from '@/components/brand-icons'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useToast } from '@/components/ui/toast'
import {
  discoverAIModels,
  removeAIProvider,
  saveAIModel,
  testAIModel,
  type listAIProviders,
} from '@/server/search.functions'

type AIModelConfig = Awaited<ReturnType<typeof listAIProviders>>[number]
type DiscoveredModel = { id: string; name?: string }
const CUSTOM_DRIVER_NAMES: Record<AICustomDriver, string> = {
  cohere: 'Cohere',
  jina: 'Jina',
  'openai-compatible': 'OpenAI-compatible',
}
const EDITABLE_BASE_URL = new Set<AIProviderId>(['cloudflare-workers-ai', 'custom'])
const DISCOVERY_DEBOUNCE_MS = 500

function providersFor(kind: AIProviderKind) {
  return aiProviderPresetIds.filter((id) => AI_PROVIDER_PRESETS[id].kinds[kind])
}

function providerFromConfig(kind: AIProviderKind, config?: AIModelConfig): { provider: AIProviderId; customDriver: AICustomDriver } {
  const fallback = kind === 'embedding' ? 'openai' : 'openrouter'
  if (!config) return { provider: fallback, customDriver: 'openai-compatible' }
  const known = providersFor(kind).find((id) => id === config.driver)
  if (Object.hasOwn(CUSTOM_DRIVER_NAMES, config.driver)) {
    const driver = config.driver as AICustomDriver
    const native = known && config.endpoint === resolveAIProviderEndpoint(kind, known)
    return { provider: native ? known : 'custom', customDriver: kind === 'embedding' ? 'openai-compatible' : driver }
  }
  return { provider: known ?? fallback, customDriver: 'openai-compatible' }
}

function isHttpUrl(value: string) {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:'
  } catch {
    return false
  }
}

function savedBaseUrl(provider: AIProviderId, config?: AIModelConfig) {
  if (!config || !EDITABLE_BASE_URL.has(provider)) return ''
  try {
    return getAIProviderBaseUrl(provider, config.endpoint) ?? ''
  } catch {
    return config.endpoint
  }
}

export function AIModelSettings({ kind, config }: { kind: AIProviderKind; config?: AIModelConfig }) {
  const { t } = useTranslation()
  const { notify } = useToast()
  const queryClient = useQueryClient()
  const formId = useId()

  const initial = providerFromConfig(kind, config)
  const initialDefaults = AI_PROVIDER_PRESETS[initial.provider].kinds[kind]
  const [provider, setProvider] = useState<AIProviderId>(initial.provider)
  const [customDriver, setCustomDriver] = useState<AICustomDriver>(initial.customDriver)
  const [baseUrl, setBaseUrl] = useState(() => savedBaseUrl(initial.provider, config))
  const [model, setModel] = useState(config?.model ?? initialDefaults?.model ?? '')
  const [dimensions, setDimensions] = useState(String(config?.dimensions ?? initialDefaults?.dimensions ?? ''))
  const [apiKey, setApiKey] = useState('')
  const [busy, setBusy] = useState<'save' | 'test' | 'remove' | null>(null)
  const [models, setModels] = useState<DiscoveredModel[]>([])
  const [discovering, setDiscovering] = useState(false)

  const preset = AI_PROVIDER_PRESETS[provider]
  const defaults = preset.kinds[kind]
  const locked = (field: AIModelConfig['lockedFields'][number]) => config?.lockedFields.includes(field) ?? false
  const baseUrlEditable = EDITABLE_BASE_URL.has(provider)
  const isCustom = provider === 'custom'
  const effectiveBaseUrl = baseUrlEditable ? baseUrl.trim() : ''
  const matchesSaved = Boolean(config && initial.provider === provider &&
    (!isCustom || initial.customDriver === customDriver) &&
    (!baseUrlEditable || effectiveBaseUrl === savedBaseUrl(provider, config)))
  const hasStoredKey = Boolean(config?.hasApiKey) && matchesSaved

  function selectProvider(next: AIProviderId) {
    setProvider(next)
    setModels([])
    setApiKey('')
    const saved = next === initial.provider ? config : undefined
    const nextDefaults = AI_PROVIDER_PRESETS[next].kinds[kind]
    if (saved) setCustomDriver(initial.customDriver)
    setBaseUrl(savedBaseUrl(next, saved))
    if (!locked('model')) setModel(saved?.model ?? nextDefaults?.model ?? '')
    if (!locked('dimensions')) setDimensions(String(saved?.dimensions ?? nextDefaults?.dimensions ?? ''))
  }

  function selectModel(next: string) {
    setModel(next)
    if (kind !== 'embedding' || locked('dimensions')) return
    const modelId = next.trim()
    if (modelId === model.trim()) return
    const savedDimensions = matchesSaved && config?.model === modelId ? config.dimensions : undefined
    const defaultDimensions = defaults?.model === modelId ? defaults.dimensions : undefined
    setDimensions(String(savedDimensions ?? defaultDimensions ?? ''))
  }

  const discoveryAuth = preset.discoveryAuth
  const discoveryKey = discoveryAuth === 'none' ? '' : apiKey.trim()
  const canDiscover =
    !locked('model') && (!baseUrlEditable || isHttpUrl(effectiveBaseUrl)) &&
    (discoveryAuth !== 'required' || Boolean(discoveryKey) || hasStoredKey)

  useEffect(() => {
    setModels([])
    if (!canDiscover) {
      setDiscovering(false)
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    async function loadModels() {
      setDiscovering(true)
      try {
        const result = await discoverAIModels({
          signal,
          data: { kind, provider, baseUrl: effectiveBaseUrl || undefined, apiKey: discoveryKey || undefined,
            customDriver: isCustom ? customDriver : undefined },
        })
        if (!signal.aborted) setModels(result)
      } catch {
        // Users can enter a model manually when discovery is unavailable.
      } finally {
        if (!signal.aborted) setDiscovering(false)
      }
    }
    const timer = setTimeout(loadModels, baseUrlEditable || discoveryKey ? DISCOVERY_DEBOUNCE_MS : 0)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [kind, provider, customDriver, isCustom, effectiveBaseUrl, discoveryKey, canDiscover, baseUrlEditable])

  function modelInput() {
    const parsedDimensions = Number(dimensions)
    return {
      kind,
      provider,
      ...(effectiveBaseUrl ? { baseUrl: effectiveBaseUrl } : {}),
      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      ...(isCustom ? { customDriver } : {}),
      model: model.trim(),
      ...(kind === 'embedding' && Number.isInteger(parsedDimensions) && parsedDimensions > 0
        ? { dimensions: parsedDimensions }
        : {}),
    }
  }

  function refreshSearchQueries() {
    void queryClient.invalidateQueries({ queryKey: ['ai-providers'] })
    void queryClient.invalidateQueries({ queryKey: ['search-index-status'] })
  }

  async function handleSave(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    setBusy('save')
    try {
      await saveAIModel({ data: modelInput() })
      setApiKey('')
      refreshSearchQueries()
      notify(t('common.savedSuccessfully'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(null)
    }
  }

  async function handleTest() {
    if (busy) return
    setBusy('test')
    try {
      const result = await testAIModel({ data: modelInput() })
      if (result.status === 'passed' && kind === 'embedding' && result.dimensions && !locked('dimensions')) {
        setDimensions(String(result.dimensions))
      }
      notify(
        result.status === 'passed' ? t('providers.testPassed') : t('providers.testFailed'),
        result.status === 'passed' ? 'success' : 'error',
      )
    } catch {
      notify(t('providers.testFailed'), 'error')
    } finally {
      setBusy(null)
    }
  }

  async function handleRemove() {
    if (!config || busy) return
    setBusy('remove')
    try {
      await removeAIProvider({ data: { configId: config.id } })
      refreshSearchQueries()
      notify(t('common.deletedSuccessfully'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(null)
    }
  }

  const providerLabel = (id: AIProviderId) => id === 'custom' ? t('metrics.ranges.custom') : AI_PROVIDER_PRESETS[id].name
  const providerOption = (id: AIProviderId) => (
    <span className="inline-flex min-w-0 items-center gap-2">
      <ProviderMark driver={id} />
      <span className="truncate">{providerLabel(id)}</span>
    </span>
  )
  const ids = {
    provider: `${formId}-provider`,
    driver: `${formId}-driver`,
    baseUrl: `${formId}-base-url`,
    model: `${formId}-model`,
    models: `${formId}-models`,
    dimensions: `${formId}-dimensions`,
    apiKey: `${formId}-api-key`,
  }
  const providerLocked = locked('driver') || locked('endpoint')

  return (
    <Card>
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0 pb-4 border-b border-border/70">
        <div className="flex items-start gap-3">
          <ProviderBrandIcon driver={provider} />
          <div>
            <CardTitle>{t(kind === 'embedding' ? 'settings.embeddingTitle' : 'settings.rerankerTitle')}</CardTitle>
            {kind === 'embedding' && <CardDescription>{t('settings.aiSearchSubtitle')}</CardDescription>}
          </div>
        </div>
        {config?.envDetected && (
          <Badge variant="secondary" className="gap-1">
            <Lock className="size-3" aria-hidden="true" />
            <span>{t('common.lockedByEnv')}</span>
          </Badge>
        )}
      </CardHeader>
      <CardContent className="pt-5">
        <form onSubmit={handleSave} className="space-y-3.5 max-w-lg" aria-busy={busy !== null || undefined}>
          <div className={isCustom && kind === 'reranker' ? 'grid gap-3 sm:grid-cols-2' : undefined}>
            <div className="space-y-1.5">
              <Label htmlFor={ids.provider}>{t('metrics.filterProvider')}</Label>
              <Select
                value={provider}
                onValueChange={(value) => selectProvider(value as AIProviderId)}
                disabled={providerLocked || busy !== null}
              >
                <SelectTrigger id={ids.provider}>
                  <SelectValue>{providerOption(provider)}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {providersFor(kind).map((id) => (
                    <SelectItem key={id} value={id} textValue={providerLabel(id)}>
                      {providerOption(id)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {isCustom && kind === 'reranker' && (
              <div className="space-y-1.5">
                <Label htmlFor={ids.driver}>{t('settings.aiDriver')}</Label>
                <Select
                  value={customDriver}
                  onValueChange={(value) => {
                    setCustomDriver(value as AICustomDriver)
                    setApiKey('')
                  }}
                  disabled={providerLocked || busy !== null}
                >
                  <SelectTrigger id={ids.driver}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {(Object.keys(CUSTOM_DRIVER_NAMES) as AICustomDriver[]).map((driver) => (
                      <SelectItem key={driver} value={driver}>
                        {CUSTOM_DRIVER_NAMES[driver]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
          </div>

          {baseUrlEditable && (
            <div className="space-y-1.5">
              <Label htmlFor={ids.baseUrl}>{t('settings.aiEndpoint')}</Label>
              <Input
                id={ids.baseUrl}
                type="url"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                value={baseUrl}
                onChange={(e) => {
                  setBaseUrl(e.target.value)
                  if (e.target.value.trim() !== effectiveBaseUrl) setApiKey('')
                }}
                placeholder={provider === 'cloudflare-workers-ai' ? 'https://api.cloudflare.com/client/v4/accounts/<ACCOUNT_ID>/ai' : undefined}
                disabled={locked('endpoint') || busy !== null}
                required
              />
            </div>
          )}

          <div className={kind === 'embedding' ? 'grid gap-3 sm:grid-cols-[1fr_10rem]' : undefined}>
            <div className="space-y-1.5">
              <Label htmlFor={ids.model} className="inline-flex items-center gap-1.5">
                <span>{t('settings.aiModel')}</span>
                {discovering && (
                  <>
                    <Loader2 className="size-3 animate-spin text-muted-foreground" aria-hidden="true" />
                    <span className="sr-only">{t('common.loading')}</span>
                  </>
                )}
              </Label>
              <Input
                id={ids.model}
                list={models.length > 0 ? ids.models : undefined}
                autoComplete="off"
                spellCheck={false}
                value={model}
                onChange={(e) => selectModel(e.target.value)}
                placeholder={defaults?.model}
                disabled={locked('model') || busy !== null}
                aria-busy={discovering || undefined}
                required
              />
              {models.length > 0 && (
                <datalist id={ids.models}>
                  {models.map((entry) => (
                    <option key={entry.id} value={entry.id}>
                      {entry.name && entry.name !== entry.id ? entry.name : undefined}
                    </option>
                  ))}
                </datalist>
              )}
            </div>
            {kind === 'embedding' && (
              <div className="space-y-1.5">
                <Label htmlFor={ids.dimensions}>{t('settings.aiDimensions')}</Label>
                <Input
                  id={ids.dimensions}
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={4096}
                  value={dimensions}
                  onChange={(e) => setDimensions(e.target.value)}
                  disabled={locked('dimensions') || busy !== null}
                />
              </div>
            )}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={ids.apiKey}>{t('settings.aiApiKey')}</Label>
            <Input
              id={ids.apiKey}
              type="password"
              autoComplete="new-password"
              spellCheck={false}
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={hasStoredKey ? t('common.leaveBlankToKeep') : undefined}
              disabled={locked('apiKey') || busy !== null}
              required={preset.requiresApiKey && !hasStoredKey}
            />
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button type="button" variant="outline" size="sm" disabled={busy !== null} onClick={(event) => {
              if (event.currentTarget.form?.reportValidity()) void handleTest()
            }}>
              {busy === 'test' ? t('providers.testing') : t('settings.testModel')}
            </Button>
            <Button type="submit" size="sm" disabled={busy !== null}>
              {busy === 'save' ? t('common.saving') : t('settings.saveModel')}
            </Button>
            {config && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="text-destructive hover:text-destructive hover:bg-destructive-soft"
                disabled={busy !== null}
                onClick={handleRemove}
              >
                {t('settings.removeModel')}
              </Button>
            )}
          </div>
        </form>
      </CardContent>
    </Card>
  )
}
