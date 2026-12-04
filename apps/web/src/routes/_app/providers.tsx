import { useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute, Link } from '@tanstack/react-router'
import {
  ArrowDownLeft,
  ArrowUpRight,
  BookOpen,
  CheckCircle2,
  ChevronRight,
  Code2,
  ExternalLink,
  Pencil,
  Plug,
  Plus,
  Sparkles,
  Star,
  Trash2,
  Wand2,
  Webhook,
} from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { ProviderBrandIcon, StatusPulse, TintedIcon } from '@/components/brand-icons'
import { CopyButton } from '@/components/copy-button'
import { EmptyState, PageHeader } from '@/components/page-header'
import { ProviderGuidePanel } from '@/components/provider-guide-panel'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardDescription, CardTitle } from '@/components/ui/card'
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
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useToast } from '@/components/ui/toast'
import { cn } from '@/lib/utils'
import {
  guideKeyFor,
  INBOUND_DRIVER_FIELDS,
  OUTBOUND_DRIVER_FIELDS,
  VERIFIED_VENDOR_LINKS,
  type GuideKey,
} from '@/lib/vendor-guides'
import { useWorkspace } from '@/lib/workspace'
import {
  createProviderConnection,
  deleteProviderConnection,
  getCloudflareEmailWorker,
  listProviderConnections,
  testProviderConnection,
  updateProviderConnection,
} from '@/server/providers.functions'

export const Route = createFileRoute('/_app/providers')({
  component: ProvidersPage,
})

type ProviderRow = Awaited<ReturnType<typeof listProviderConnections>>[number]
type DriverKey = 'cloudflare' | 'resend' | 'ses' | 'smtp' | 'imap' | 'pop3'
type InboundDriverKey = 'cloudflare' | 'resend' | 'ses' | 'imap' | 'pop3'

function generateWebhookSecret() {
  const bytes = new Uint8Array(24)
  crypto.getRandomValues(bytes)
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `whsec_${hex}`
}

function ProvidersPage() {
  const { t } = useTranslation()
  const { notify } = useToast()
  const { organizationId } = useWorkspace()
  const queryClient = useQueryClient()

  // Create modal state
  const [createOpen, setCreateOpen] = useState(false)
  const [direction, setDirection] = useState<'inbound' | 'outbound'>('outbound')
  const [driver, setDriver] = useState<string>('resend')
  const [name, setName] = useState('')
  const [fields, setFields] = useState<Record<string, string>>({})
  const [revealCreateSecret, setRevealCreateSecret] = useState(false)
  const [modalTestStatus, setModalTestStatus] = useState<'passed' | 'failed' | 'unavailable' | null>(null)

  // Detail & Edit modal state
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(null)
  const [detailTab, setDetailTab] = useState<'overview' | 'edit'>('overview')
  const [editName, setEditName] = useState('')
  const [editEnabled, setEditEnabled] = useState(true)
  const [editIsDefault, setEditIsDefault] = useState(false)
  const [editFields, setEditFields] = useState<Record<string, string>>({})
  const [revealEditSecret, setRevealEditSecret] = useState(false)
  const [editTestStatus, setEditTestStatus] = useState<'passed' | 'failed' | 'unavailable' | null>(null)

  const [busy, setBusy] = useState(false)
  const [guideKey, setGuideKey] = useState<GuideKey | null>(null)
  const [workerModal, setWorkerModal] = useState<{
    connection: ProviderRow
    data: Awaited<ReturnType<typeof getCloudflareEmailWorker>>
  } | null>(null)

  const providersQuery = useQuery({
    queryKey: ['providers', organizationId],
    enabled: Boolean(organizationId),
    queryFn: () => listProviderConnections({ data: { organizationId: organizationId! } }),
  })

  const providers = providersQuery.data ?? []
  const inbound = providers.filter((p) => p.direction === 'inbound')
  const outbound = providers.filter((p) => p.direction === 'outbound')
  const selectedProvider = providers.find((p) => p.id === selectedProviderId) ?? null

  const createFieldSpecs =
    direction === 'inbound' ? (INBOUND_DRIVER_FIELDS[driver] ?? []) : (OUTBOUND_DRIVER_FIELDS[driver] ?? [])
  const editFieldSpecs = selectedProvider
    ? selectedProvider.direction === 'inbound'
      ? (INBOUND_DRIVER_FIELDS[selectedProvider.driver] ?? [])
      : (OUTBOUND_DRIVER_FIELDS[selectedProvider.driver] ?? [])
    : []

  const origin = typeof window !== 'undefined' ? window.location.origin : ''

  function webhookUrlFor(p: ProviderRow) {
    if (p.direction === 'inbound' && p.driver === 'cloudflare') return `${origin}/webhooks/inbound/cloudflare/${p.id}`
    if (p.direction === 'inbound' && p.driver === 'resend') return `${origin}/webhooks/inbound/resend/${p.id}`
    if (p.direction === 'outbound' && p.driver === 'resend') return `${origin}/webhooks/events/resend/${p.id}`
    if (p.driver === 'ses') return `${origin}/webhooks/inbound/ses/${p.id}`
    return null
  }

  function isSetupManaged(p: ProviderRow) {
    return p.id === `setup-${p.direction}-${p.driver}-${p.organizationId}`
  }

  function supportsLiveTest(p: ProviderRow) {
    return !(p.direction === 'inbound' && p.driver === 'cloudflare')
  }

  function summaryTextFor(p: ProviderRow) {
    const caps = p.capabilities as Record<string, unknown>
    const pub = p.fields as Record<string, string | undefined>
    if (p.direction === 'outbound') {
      if (pub.host) return pub.port ? `${pub.host}:${pub.port}` : pub.host
      if (pub.region) return pub.region
      return caps.supportsDeliveryEvents ? t('providers.cap.deliveryEvents') : t('providers.cap.acceptanceOnly')
    }
    if (pub.host) return pub.port ? `${pub.host}:${pub.port}` : pub.host
    return t(`providers.inboundSummary.${p.driver as InboundDriverKey}`)
  }

  function nextStepHintFor(p: ProviderRow) {
    if (p.direction === 'inbound' && (p.driver === 'cloudflare' || p.driver === 'resend' || p.driver === 'ses')) {
      return t(`providers.nextStepHint.${p.driver}`)
    }
    return t('providers.webhookHint')
  }

  function openDetail(p: ProviderRow, tab: 'overview' | 'edit' = 'overview') {
    setSelectedProviderId(p.id)
    setDetailTab(tab)
    setEditName(p.name)
    setEditEnabled(p.enabled)
    setEditIsDefault(p.isDefault)
    const initial: Record<string, string> = {}
    const specs =
      p.direction === 'inbound' ? (INBOUND_DRIVER_FIELDS[p.driver] ?? []) : (OUTBOUND_DRIVER_FIELDS[p.driver] ?? [])
    for (const spec of specs) {
      if (!spec.secret) {
        const val = p.fields[spec.key]
        if (val !== undefined) initial[spec.key] = val
      }
    }
    setEditFields(initial)
    setRevealEditSecret(false)
    setEditTestStatus(null)
  }

  function cleanedMap(source: Record<string, string>) {
    const cleaned: Record<string, string> = {}
    for (const [k, v] of Object.entries(source)) {
      if (v.trim()) cleaned[k] = v.trim()
    }
    return cleaned
  }

  function buildEditedFieldsPatch(p: ProviderRow) {
    if (isSetupManaged(p)) return undefined
    const patch: Record<string, string> = {}
    let changed = false
    for (const spec of editFieldSpecs) {
      const raw = (editFields[spec.key] ?? '').trim()
      if (spec.secret) {
        if (raw) {
          patch[spec.key] = raw
          changed = true
        }
      } else {
        const prev = (p.fields[spec.key] ?? '').trim()
        if (raw) patch[spec.key] = raw
        if (raw !== prev) changed = true
      }
    }
    return changed ? patch : undefined
  }

  async function handleTestUnsaved() {
    if (!organizationId) return
    setBusy(true)
    setModalTestStatus(null)
    try {
      const res = await testProviderConnection({
        data: { organizationId, configuration: { direction, driver, fields: cleanedMap(fields) } },
      })
      setModalTestStatus(res.status)
    } catch {
      setModalTestStatus('failed')
    } finally {
      setBusy(false)
    }
  }

  async function handleCreate(event: FormEvent) {
    event.preventDefault()
    if (!organizationId) return
    setBusy(true)
    try {
      const cleaned = cleanedMap(fields)
      const created = await createProviderConnection({
        data: {
          organizationId,
          connection:
            direction === 'inbound'
              ? { direction: 'inbound', driver: driver as InboundDriverKey, name: name.trim(), fields: cleaned }
              : { direction: 'outbound', driver: driver as 'cloudflare' | 'resend' | 'ses' | 'smtp', name: name.trim(), fields: cleaned },
        },
      })
      await queryClient.invalidateQueries({ queryKey: ['providers', organizationId] })
      setCreateOpen(false)
      setName('')
      setFields({})
      setRevealCreateSecret(false)
      setModalTestStatus(null)
      notify(t('common.savedSuccessfully'), 'success')

      // Immediately guide webhook-based inbound connections to their Webhook URL / Worker deployment
      if (created.direction === 'inbound' && (created.driver === 'cloudflare' || created.driver === 'resend' || created.driver === 'ses')) {
        openDetail(created, 'overview')
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  async function handleTestExisting(p: ProviderRow, overrideFields?: Record<string, string>) {
    if (!organizationId) return
    setBusy(true)
    try {
      const res = await testProviderConnection({
        data: {
          organizationId,
          connectionId: p.id,
          configuration: overrideFields ? { fields: overrideFields } : {},
        },
      })
      if (!overrideFields) {
        void queryClient.invalidateQueries({ queryKey: ['providers', organizationId] })
      }
      if (selectedProviderId === p.id && detailTab === 'edit') {
        setEditTestStatus(res.status)
      } else {
        notify(
          res.status === 'passed'
            ? t('providers.testPassed')
            : res.status === 'unavailable'
              ? t('providers.testUnavailable')
              : t('providers.testFailed'),
          res.status === 'passed' ? 'success' : res.status === 'failed' ? 'error' : 'default',
        )
      }
    } catch {
      if (selectedProviderId === p.id && detailTab === 'edit') {
        setEditTestStatus('failed')
      } else {
        notify(t('providers.testFailed'), 'error')
      }
    } finally {
      setBusy(false)
    }
  }

  async function handleSaveEdit(event: FormEvent) {
    event.preventDefault()
    if (!organizationId || !selectedProvider) return
    const trimmedName = editName.trim()
    if (!trimmedName) return

    const fieldsPatch = buildEditedFieldsPatch(selectedProvider)
    const changes: { name?: string; enabled?: boolean; isDefault?: boolean; fields?: Record<string, string> } = {}
    if (trimmedName !== selectedProvider.name) changes.name = trimmedName
    if (editEnabled !== selectedProvider.enabled) changes.enabled = editEnabled
    if (editIsDefault !== selectedProvider.isDefault) changes.isDefault = editIsDefault
    if (fieldsPatch) changes.fields = fieldsPatch

    if (Object.keys(changes).length === 0) {
      setDetailTab('overview')
      notify(t('common.savedSuccessfully'), 'success')
      return
    }

    setBusy(true)
    try {
      const updated = await updateProviderConnection({
        data: { organizationId, connectionId: selectedProvider.id, changes },
      })
      void queryClient.invalidateQueries({ queryKey: ['providers', organizationId] })
      openDetail(updated, 'overview')
      notify(t('common.savedSuccessfully'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  async function handleToggleEnabled(p: ProviderRow, nextEnabled: boolean) {
    if (!organizationId) return
    setBusy(true)
    try {
      const updated = await updateProviderConnection({
        data: { organizationId, connectionId: p.id, changes: { enabled: nextEnabled } },
      })
      setEditEnabled(updated.enabled)
      void queryClient.invalidateQueries({ queryKey: ['providers', organizationId] })
      notify(t('common.savedSuccessfully'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  async function handleSetDefault(p: ProviderRow) {
    if (!organizationId || p.isDefault) return
    setBusy(true)
    try {
      const updated = await updateProviderConnection({
        data: { organizationId, connectionId: p.id, changes: { isDefault: true } },
      })
      setEditIsDefault(updated.isDefault)
      void queryClient.invalidateQueries({ queryKey: ['providers', organizationId] })
      notify(t('common.savedSuccessfully'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  async function handleDelete(p: ProviderRow) {
    if (!organizationId || !window.confirm(t('providers.deleteConfirm', { name: p.name }))) return
    setBusy(true)
    try {
      await deleteProviderConnection({ data: { organizationId, connectionId: p.id } })
      void queryClient.invalidateQueries({ queryKey: ['providers', organizationId] })
      if (selectedProviderId === p.id) setSelectedProviderId(null)
      notify(t('common.deletedSuccessfully'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  async function handleOpenWorker(p: ProviderRow) {
    if (!organizationId) return
    try {
      const data = await getCloudflareEmailWorker({ data: { organizationId, connectionId: p.id } })
      setWorkerModal({ connection: p, data })
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    }
  }

  function renderList(list: ProviderRow[]) {
    if (list.length === 0) {
      return (
        <EmptyState
          icon={Plug}
          title={t('providers.emptyTitle')}
          description={t('providers.emptyHint')}
          action={
            <Button size="sm" onClick={() => setCreateOpen(true)}>
              <Plus className="size-3.5" />
              <span>{t('providers.addProvider')}</span>
            </Button>
          }
        />
      )
    }

    return (
      <div className="grid gap-4 grid-cols-[repeat(auto-fill,minmax(min(100%,320px),1fr))]">
        {list.map((p) => {
          const statusTone = !p.enabled
            ? 'neutral'
            : p.health === 'healthy'
              ? 'healthy'
              : p.health === 'unhealthy'
                ? 'error'
                : 'neutral'
          const statusLabel = !p.enabled ? t('common.disabled') : t(`common.${p.health}`)
          const summary = summaryTextFor(p)
          const isCloudflareInbound = p.direction === 'inbound' && p.driver === 'cloudflare'
          const isWebhookInbound = p.direction === 'inbound' && (p.driver === 'resend' || p.driver === 'ses')

          return (
            <Card
              key={p.id}
              role="button"
              tabIndex={0}
              onClick={() => openDetail(p, 'overview')}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  openDetail(p, 'overview')
                }
              }}
              className={cn(
                'card-interactive group cursor-pointer gap-0 p-0 overflow-hidden min-w-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                !p.enabled && 'opacity-75',
              )}
            >
              {/* Card Top: Brand Icon + Title + Status */}
              <div className="p-4 sm:p-5 space-y-3 flex-1 min-w-0">
                <div className="flex items-start justify-between gap-2.5 min-w-0">
                  <div className="flex items-center gap-3 min-w-0 flex-1">
                    <ProviderBrandIcon driver={p.driver} size="md" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <CardTitle className="truncate">{p.name}</CardTitle>
                        {p.isDefault && (
                          <Badge variant="default" className="gap-1 shrink-0 px-2 py-0">
                            <Star className="size-2.5 fill-current" />
                            <span>{t('providers.defaultBadge')}</span>
                          </Badge>
                        )}
                      </div>
                      <CardDescription className="truncate mt-0.5">
                        {t(`providers.drivers.${p.driver as DriverKey}`)}
                      </CardDescription>
                    </div>
                  </div>
                  <div className="shrink-0">
                    <StatusPulse tone={statusTone} label={statusLabel} />
                  </div>
                </div>

                {/* Human-friendly one-line summary */}
                <p className="text-xs text-muted-foreground leading-relaxed line-clamp-2">{summary}</p>
              </div>

              {/* Intuitive Action Footer — immediately shows what to configure next */}
              <div className="flex items-center justify-between gap-2 border-t border-border/70 bg-muted/25 px-4 py-2.5">
                <div
                  className="flex items-center gap-1 min-w-0"
                  onClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => e.stopPropagation()}
                >
                  {isCloudflareInbound ? (
                    <>
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-7 px-2.5 text-xs"
                        onClick={() => void handleOpenWorker(p)}
                      >
                        <Code2 className="size-3.5 text-primary" />
                        <span>{t('providers.openWorker')}</span>
                      </Button>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            className="size-7"
                            aria-label={t('common.edit')}
                            onClick={() => openDetail(p, 'edit')}
                          >
                            <Pencil className="size-3.5" />
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent>{t('common.edit')}</TooltipContent>
                      </Tooltip>
                    </>
                  ) : isWebhookInbound ? (
                    <>
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-7 px-2.5 text-xs"
                        onClick={() => openDetail(p, 'overview')}
                      >
                        <Webhook className="size-3.5 text-primary" />
                        <span>{t('providers.webhookSetup')}</span>
                      </Button>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            className="size-7"
                            disabled={busy}
                            aria-label={t('providers.testConnection')}
                            onClick={() => void handleTestExisting(p)}
                          >
                            <CheckCircle2 className="size-3.5" />
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent>{t('providers.testConnection')}</TooltipContent>
                      </Tooltip>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            className="size-7"
                            aria-label={t('common.edit')}
                            onClick={() => openDetail(p, 'edit')}
                          >
                            <Pencil className="size-3.5" />
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent>{t('common.edit')}</TooltipContent>
                      </Tooltip>
                    </>
                  ) : (
                    <>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs"
                        onClick={() => openDetail(p, 'edit')}
                      >
                        <Pencil className="size-3" />
                        <span>{t('common.edit')}</span>
                      </Button>
                      {supportsLiveTest(p) && (
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              className="size-7"
                              disabled={busy}
                              aria-label={t('providers.testConnection')}
                              onClick={() => void handleTestExisting(p)}
                            >
                              <CheckCircle2 className="size-3.5" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>{t('providers.testConnection')}</TooltipContent>
                        </Tooltip>
                      )}
                    </>
                  )}
                  {!p.isDefault && p.enabled && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          className="size-7"
                          disabled={busy}
                          aria-label={t('providers.setAsDefault')}
                          onClick={() => void handleSetDefault(p)}
                        >
                          <Star className="size-3.5" />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>{t('providers.setAsDefault')}</TooltipContent>
                    </Tooltip>
                  )}
                </div>

                <span className="inline-flex items-center gap-0.5 text-xs font-medium text-muted-foreground shrink-0 transition-colors group-hover:text-primary">
                  <span>{t('providers.details')}</span>
                  <ChevronRight className="size-3.5 transition-transform group-hover:translate-x-0.5" />
                </span>
              </div>
            </Card>
          )
        })}
      </div>
    )
  }

  const selectedWebhookUrl = selectedProvider ? webhookUrlFor(selectedProvider) : null
  const selectedCaps = (selectedProvider?.capabilities ?? {}) as Record<string, unknown>
  const selectedIsSetupManaged = selectedProvider ? isSetupManaged(selectedProvider) : false
  const selectedVendorLinks = selectedProvider
    ? VERIFIED_VENDOR_LINKS[guideKeyFor(selectedProvider.direction, selectedProvider.driver)]
    : null
  const createHintKey =
    direction === 'inbound' && (driver === 'cloudflare' || driver === 'resend' || driver === 'ses')
      ? (`providers.createHint.${driver}` as const)
      : null

  return (
    <div className="workspace-page animate-page-in" data-route="providers">
      <PageHeader
        icon={Plug}
        title={t('providers.title')}
        description={t('providers.subtitle')}
        actions={
          <Button
            size="sm"
            onClick={() => {
              setModalTestStatus(null)
              setRevealCreateSecret(false)
              setCreateOpen(true)
            }}
            disabled={!organizationId}
          >
            <Plus className="size-3.5" />
            <span>{t('providers.addProvider')}</span>
          </Button>
        }
      />

      {providersQuery.isLoading ? (
        <div className="grid gap-4 grid-cols-[repeat(auto-fill,minmax(min(100%,320px),1fr))]">
          <Skeleton className="h-40 w-full rounded-2xl" />
          <Skeleton className="h-40 w-full rounded-2xl" />
        </div>
      ) : (
        <Tabs defaultValue="outbound">
          <TabsList>
            <TabsTrigger value="outbound">
              <ArrowUpRight className="size-3.5" />
              <span>{t('providers.outboundTab')}</span>
              <Badge variant="secondary" className="ml-0.5 px-1.5 py-0 tabular-nums">
                {outbound.length}
              </Badge>
            </TabsTrigger>
            <TabsTrigger value="inbound">
              <ArrowDownLeft className="size-3.5" />
              <span>{t('providers.inboundTab')}</span>
              <Badge variant="secondary" className="ml-0.5 px-1.5 py-0 tabular-nums">
                {inbound.length}
              </Badge>
            </TabsTrigger>
          </TabsList>
          <TabsContent value="outbound">{renderList(outbound)}</TabsContent>
          <TabsContent value="inbound">{renderList(inbound)}</TabsContent>
        </Tabs>
      )}

      {/* Provider Detail & Edit Modal */}
      <Dialog open={Boolean(selectedProvider)} onOpenChange={(o) => !o && setSelectedProviderId(null)}>
        <DialogContent padded={false} className="max-w-xl">
          {selectedProvider && (
            <>
              <div className="border-b border-border/70 px-6 py-4 space-y-3">
                <DialogHeader icon={<ProviderBrandIcon driver={selectedProvider.driver} size="md" />}>
                  <div className="flex flex-wrap items-center gap-2">
                    <DialogTitle>{selectedProvider.name}</DialogTitle>
                    {selectedProvider.isDefault && (
                      <Badge variant="default" className="gap-1">
                        <Star className="size-2.5 fill-current" />
                        <span>{t('providers.defaultBadge')}</span>
                      </Badge>
                    )}
                    <StatusPulse
                      tone={
                        !selectedProvider.enabled
                          ? 'neutral'
                          : selectedProvider.health === 'healthy'
                            ? 'healthy'
                            : selectedProvider.health === 'unhealthy'
                              ? 'error'
                              : 'neutral'
                      }
                      label={!selectedProvider.enabled ? t('common.disabled') : t(`common.${selectedProvider.health}`)}
                    />
                  </div>
                  <DialogDescription>
                    {t(`providers.${selectedProvider.direction === 'inbound' ? 'inboundTab' : 'outboundTab'}`)} ·{' '}
                    {t(`providers.drivers.${selectedProvider.driver as DriverKey}`)}
                  </DialogDescription>
                </DialogHeader>

                {/* Clean View / Edit Switcher */}
                <div className="inline-flex rounded-xl border border-border/60 bg-muted/80 p-1 gap-0.5">
                  <button
                    type="button"
                    onClick={() => setDetailTab('overview')}
                    className={cn(
                      'rounded-lg px-3 py-1 text-xs font-medium transition-colors cursor-pointer',
                      detailTab === 'overview'
                        ? 'bg-card text-foreground ring-1 ring-border/75 font-semibold'
                        : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {t('providers.overviewTab')}
                  </button>
                  <button
                    type="button"
                    onClick={() => openDetail(selectedProvider, 'edit')}
                    className={cn(
                      'inline-flex items-center gap-1.5 rounded-lg px-3 py-1 text-xs font-medium transition-colors cursor-pointer',
                      detailTab === 'edit'
                        ? 'bg-card text-foreground ring-1 ring-border/75 font-semibold'
                        : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    <Pencil className="size-3" />
                    <span>{t('providers.editTab')}</span>
                  </button>
                </div>
              </div>

              {detailTab === 'overview' ? (
                <>
                  <DialogBody className="space-y-4">
                    {/* Quick Enable / Disable + Default Row */}
                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/80 bg-muted/25 px-4 py-3">
                      <div className="flex items-center gap-3">
                        <Switch
                          id="detail-provider-enabled"
                          checked={selectedProvider.enabled}
                          disabled={busy}
                          onCheckedChange={(checked) => void handleToggleEnabled(selectedProvider, checked)}
                        />
                        <div className="space-y-0.5">
                          <Label htmlFor="detail-provider-enabled" className="text-sm font-medium">
                            {t('providers.enabledLabel')}
                          </Label>
                          <p className="text-xs text-muted-foreground">
                            {selectedProvider.enabled ? t('common.enabled') : t('common.disabled')}
                          </p>
                        </div>
                      </div>
                      {!selectedProvider.isDefault && selectedProvider.enabled && (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={busy}
                          onClick={() => void handleSetDefault(selectedProvider)}
                        >
                          <Star className="size-3.5" />
                          <span>{t('providers.setAsDefault')}</span>
                        </Button>
                      )}
                    </div>

                    {/* Self-explanatory Webhook & Next-Step Configuration */}
                    {selectedWebhookUrl && (
                      <div className="rounded-xl border border-border/80 bg-muted/20 p-4 space-y-3">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5">
                            <Webhook className="size-3.5 text-primary" />
                            <p className="eyebrow text-foreground">{t('providers.webhookEndpoint')}</p>
                          </div>
                          <CopyButton value={selectedWebhookUrl} />
                        </div>

                        <div className="rounded-xl border code-surface px-3.5 py-2.5">
                          <code className="block font-mono text-xs break-all text-code-accent">{selectedWebhookUrl}</code>
                        </div>

                        <p className="text-xs text-muted-foreground leading-relaxed">
                          {nextStepHintFor(selectedProvider)}
                        </p>

                        <div className="flex flex-wrap items-center gap-2 pt-0.5">
                          {selectedProvider.direction === 'inbound' && selectedProvider.driver === 'cloudflare' && (
                            <Button
                              size="sm"
                              onClick={() => void handleOpenWorker(selectedProvider)}
                            >
                              <Code2 className="size-3.5" />
                              <span>{t('providers.openWorker')}</span>
                            </Button>
                          )}
                          {selectedVendorLinks?.dashboardUrl && (
                            <Button variant="outline" size="sm" asChild>
                              <a href={selectedVendorLinks.dashboardUrl} target="_blank" rel="noreferrer">
                                <span>{t('common.openDashboard')}</span>
                                <ExternalLink className="size-3.5 opacity-70" />
                              </a>
                            </Button>
                          )}
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => setGuideKey(guideKeyFor(selectedProvider.direction, selectedProvider.driver))}
                          >
                            <BookOpen className="size-3.5" />
                            <span>{t('providers.setupGuideLink')}</span>
                          </Button>
                        </div>
                      </div>
                    )}

                    {/* Outbound Capabilities (Honest Delivery Tracking) */}
                    {selectedProvider.direction === 'outbound' && (
                      <div className="space-y-2">
                        <p className="eyebrow">{t('providers.capabilities')}</p>
                        <div className="flex flex-wrap gap-1.5">
                          <Badge variant={selectedCaps.supportsDeliveryEvents ? 'success' : 'secondary'}>
                            {selectedCaps.supportsDeliveryEvents
                              ? t('providers.cap.deliveryEvents')
                              : t('providers.cap.acceptanceOnly')}
                          </Badge>
                          {Boolean(selectedCaps.supportsComplaintEvents) && (
                            <Badge variant="info">{t('providers.cap.complaintEvents')}</Badge>
                          )}
                          {Boolean(selectedCaps.supportsAttachments) && (
                            <Badge variant="outline">{t('providers.cap.attachments')}</Badge>
                          )}
                        </div>
                      </div>
                    )}

                    {/* Public Non-Secret Connection Summary (e.g., Host/Port/Region) */}
                    {Object.keys(selectedProvider.fields).length > 0 && (
                      <div className="rounded-xl border border-border/80 divide-y divide-border/70">
                        {editFieldSpecs
                          .filter((spec) => !spec.secret && selectedProvider.fields[spec.key])
                          .map((spec) => (
                            <div key={spec.key} className="flex items-center justify-between gap-3 px-4 py-2.5 text-xs">
                              <span className="text-muted-foreground">{t(spec.labelKey)}</span>
                              <span className="font-mono font-medium text-foreground truncate">
                                {selectedProvider.fields[spec.key]}
                              </span>
                            </div>
                          ))}
                      </div>
                    )}

                    {/* Guide shortcut for non-webhook connections (SMTP / IMAP / POP3 / Cloudflare Outbound) */}
                    {!selectedWebhookUrl && (
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        {selectedVendorLinks?.dashboardUrl && (
                          <Button variant="outline" size="sm" asChild>
                            <a href={selectedVendorLinks.dashboardUrl} target="_blank" rel="noreferrer">
                              <span>{t('common.openDashboard')}</span>
                              <ExternalLink className="size-3.5 opacity-70" />
                            </a>
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setGuideKey(guideKeyFor(selectedProvider.direction, selectedProvider.driver))}
                        >
                          <BookOpen className="size-3.5" />
                          <span>{t('providers.setupGuideLink')}</span>
                        </Button>
                      </div>
                    )}
                  </DialogBody>

                  <DialogFooter className="border-t border-border/70 bg-muted/35 px-6 py-3.5">
                    <div className="flex flex-wrap items-center justify-between w-full gap-2">
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        className="text-destructive hover:text-destructive hover:bg-destructive-soft"
                        onClick={() => void handleDelete(selectedProvider)}
                      >
                        <Trash2 className="size-3.5" />
                        <span>{t('common.delete')}</span>
                      </Button>

                      <div className="flex items-center gap-2">
                        {supportsLiveTest(selectedProvider) && (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={busy}
                            onClick={() => void handleTestExisting(selectedProvider)}
                          >
                            <CheckCircle2 className="size-3.5" />
                            <span>{t('providers.testConnection')}</span>
                          </Button>
                        )}
                        <Button size="sm" onClick={() => openDetail(selectedProvider, 'edit')}>
                          <Pencil className="size-3.5" />
                          <span>{t('common.edit')}</span>
                        </Button>
                      </div>
                    </div>
                  </DialogFooter>
                </>
              ) : (
                <form onSubmit={handleSaveEdit} className="flex flex-col min-h-0 flex-1">
                  <DialogBody className="space-y-4">
                    <div className="space-y-1.5">
                      <Label htmlFor="edit-prov-name">
                        {t('providers.connectionName')}
                        <span className="text-destructive ml-0.5">*</span>
                      </Label>
                      <Input
                        id="edit-prov-name"
                        value={editName}
                        onChange={(e) => setEditName(e.target.value)}
                        required
                      />
                    </div>

                    <div className="grid gap-2.5 sm:grid-cols-2">
                      <div className="flex items-center justify-between gap-3 rounded-xl border border-border/80 bg-muted/25 px-4 py-3">
                        <Label htmlFor="edit-prov-enabled" className="text-sm font-medium">
                          {t('providers.enabledLabel')}
                        </Label>
                        <Switch
                          id="edit-prov-enabled"
                          checked={editEnabled}
                          onCheckedChange={setEditEnabled}
                        />
                      </div>
                      <div className="flex items-center justify-between gap-3 rounded-xl border border-border/80 bg-muted/25 px-4 py-3">
                        <Label htmlFor="edit-prov-default" className="text-sm font-medium">
                          {t('providers.isDefaultLabel')}
                        </Label>
                        <Switch
                          id="edit-prov-default"
                          checked={editIsDefault}
                          onCheckedChange={setEditIsDefault}
                        />
                      </div>
                    </div>

                    {selectedIsSetupManaged ? (
                      <Alert variant="info">
                        <BookOpen className="size-4" />
                        <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                          <span>{t('providers.setupManagedNotice')}</span>
                          <Button variant="outline" size="sm" asChild>
                            <Link to="/setup" onClick={() => setSelectedProviderId(null)}>
                              {t('settings.reopenSetup')}
                            </Link>
                          </Button>
                        </AlertDescription>
                      </Alert>
                    ) : (
                      <div className="space-y-3.5 rounded-xl border border-border/80 bg-muted/30 p-4">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-foreground">{t('providers.configureCredentials')}</span>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 text-xs text-primary"
                            onClick={() => setGuideKey(guideKeyFor(selectedProvider.direction, selectedProvider.driver))}
                          >
                            <BookOpen className="size-3.5" />
                            <span>{t('providers.setupGuideLink')}</span>
                          </Button>
                        </div>

                        <div className="grid gap-3 sm:grid-cols-2">
                          {editFieldSpecs.map((spec) => {
                            const hasSavedSecret =
                              spec.secret && selectedProvider.configuredSecretFields.includes(spec.key)
                            const canGenerate =
                              selectedProvider.direction === 'inbound' &&
                              selectedProvider.driver === 'cloudflare' &&
                              spec.key === 'webhookSecret'
                            const val = editFields[spec.key] ?? ''
                            return (
                              <div
                                key={spec.key}
                                className={cn(
                                  'space-y-1.5',
                                  (spec.key === 'topicArn' ||
                                    spec.key === 'webhookSecret' ||
                                    spec.key === 'apiKey' ||
                                    spec.key === 'apiToken') &&
                                    'sm:col-span-2',
                                )}
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <Label htmlFor={`edit-prov-${spec.key}`}>
                                    {t(spec.labelKey)}
                                    {spec.required && !hasSavedSecret && <span className="text-destructive ml-0.5">*</span>}
                                  </Label>
                                  {canGenerate && (
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="sm"
                                      className="h-6 px-2 text-2xs text-primary"
                                      onClick={() => {
                                        setEditFields((prev) => ({ ...prev, [spec.key]: generateWebhookSecret() }))
                                        setRevealEditSecret(true)
                                      }}
                                    >
                                      <Wand2 className="size-3" />
                                      <span>{t('providers.generateSecret')}</span>
                                    </Button>
                                  )}
                                </div>
                                {spec.options ? (
                                  <Select
                                    value={val || spec.options[0]!.value}
                                    onValueChange={(v) => setEditFields((prev) => ({ ...prev, [spec.key]: v }))}
                                  >
                                    <SelectTrigger id={`edit-prov-${spec.key}`}>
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
                                  <div className="flex items-center gap-1.5">
                                    <Input
                                      id={`edit-prov-${spec.key}`}
                                      type={spec.secret && !(canGenerate && revealEditSecret) ? 'password' : 'text'}
                                      value={val}
                                      onChange={(e) => setEditFields((prev) => ({ ...prev, [spec.key]: e.target.value }))}
                                      placeholder={hasSavedSecret ? t('common.leaveBlankToKeep') : spec.placeholder}
                                      required={spec.required && !hasSavedSecret}
                                      className={canGenerate && revealEditSecret ? 'font-mono text-xs' : undefined}
                                    />
                                    {canGenerate && val && <CopyButton value={val} size="icon-sm" />}
                                  </div>
                                )}
                              </div>
                            )
                          })}
                        </div>

                        {editTestStatus && (
                          <Alert
                            variant={
                              editTestStatus === 'passed'
                                ? 'success'
                                : editTestStatus === 'failed'
                                  ? 'destructive'
                                  : 'warning'
                            }
                          >
                            <AlertDescription>
                              {editTestStatus === 'passed'
                                ? t('providers.testPassed')
                                : editTestStatus === 'failed'
                                  ? t('providers.testFailed')
                                  : t('providers.testUnavailable')}
                            </AlertDescription>
                          </Alert>
                        )}
                      </div>
                    )}
                  </DialogBody>

                  <DialogFooter className="border-t border-border/70 bg-muted/35 px-6 py-3.5">
                    <div className="flex flex-wrap items-center justify-between w-full gap-2">
                      {supportsLiveTest(selectedProvider) && !selectedIsSetupManaged ? (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={busy}
                          onClick={() => void handleTestExisting(selectedProvider, buildEditedFieldsPatch(selectedProvider))}
                        >
                          <Sparkles className="size-3.5 text-primary" />
                          <span>{t('providers.testConnection')}</span>
                        </Button>
                      ) : (
                        <span />
                      )}
                      <div className="flex items-center gap-2">
                        <Button variant="ghost" size="sm" onClick={() => setDetailTab('overview')}>
                          {t('common.cancel')}
                        </Button>
                        <Button type="submit" size="sm" disabled={busy}>
                          {busy ? t('common.saving') : t('common.save')}
                        </Button>
                      </div>
                    </div>
                  </DialogFooter>
                </form>
              )}
            </>
          )}
        </DialogContent>
      </Dialog>

      {/* Visual Card-Picker Add Provider Modal */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent padded={false} className="max-w-2xl">
          <DialogHeader
            className="border-b border-border/70 px-6 py-4"
            icon={<ProviderBrandIcon driver={driver} size="md" />}
          >
            <DialogTitle>{t('providers.addProvider')}</DialogTitle>
            <DialogDescription>{t('providers.subtitle')}</DialogDescription>
          </DialogHeader>

          <form onSubmit={handleCreate} className="flex flex-col min-h-0 flex-1">
            <DialogBody className="space-y-5">
              {/* Direction Visual Cards */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={() => {
                    setDirection('outbound')
                    setDriver('resend')
                    setFields({})
                    setRevealCreateSecret(false)
                    setModalTestStatus(null)
                  }}
                  aria-pressed={direction === 'outbound'}
                  className={cn(
                    'flex items-start gap-3 rounded-xl border p-3.5 text-left transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                    direction === 'outbound' ? 'border-primary/50 bg-accent/60' : 'border-border/80 hover:bg-muted/70',
                  )}
                >
                  <TintedIcon icon={ArrowUpRight} tone={direction === 'outbound' ? 'primary' : 'neutral'} />
                  <div className="min-w-0">
                    <p className="text-xs font-semibold">{t('providers.outboundTab')}</p>
                    <p className="text-2xs text-muted-foreground mt-0.5">
                      {t('providers.outboundDesc')}
                    </p>
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDirection('inbound')
                    setDriver('cloudflare')
                    setFields({})
                    setRevealCreateSecret(false)
                    setModalTestStatus(null)
                  }}
                  aria-pressed={direction === 'inbound'}
                  className={cn(
                    'flex items-start gap-3 rounded-xl border p-3.5 text-left transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                    direction === 'inbound' ? 'border-primary/50 bg-accent/60' : 'border-border/80 hover:bg-muted/70',
                  )}
                >
                  <TintedIcon icon={ArrowDownLeft} tone={direction === 'inbound' ? 'primary' : 'neutral'} />
                  <div className="min-w-0">
                    <p className="text-xs font-semibold">{t('providers.inboundTab')}</p>
                    <p className="text-2xs text-muted-foreground mt-0.5">
                      {t('providers.inboundDesc')}
                    </p>
                  </div>
                </button>
              </div>

              {/* Provider Brand Picker Grid */}
              <div className="space-y-2">
                <Label>{t('providers.chooseProvider')}</Label>
                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2">
                  {(direction === 'inbound'
                    ? (['cloudflare', 'resend', 'ses', 'imap', 'pop3'] as const)
                    : (['cloudflare', 'resend', 'ses', 'smtp'] as const)
                  ).map((d) => {
                    const selected = driver === d
                    return (
                      <button
                        key={d}
                        type="button"
                        onClick={() => {
                          setDriver(d)
                          setFields({})
                          setRevealCreateSecret(false)
                          setModalTestStatus(null)
                        }}
                        aria-pressed={selected}
                        className={cn(
                          'flex items-center gap-2.5 rounded-xl border p-2.5 text-left transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                          selected ? 'border-primary/50 bg-accent/60' : 'border-border/80 bg-card hover:bg-muted/70',
                        )}
                      >
                        <ProviderBrandIcon driver={d} size="sm" />
                        <span className="text-xs font-medium truncate">{t(`providers.drivers.${d}`)}</span>
                      </button>
                    )
                  })}
                </div>
              </div>

              {/* Credentials Section */}
              <div className="space-y-3.5 rounded-xl border border-border/80 bg-muted/35 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-foreground">{t('providers.configureCredentials')}</span>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 text-xs text-primary"
                    onClick={() => setGuideKey(guideKeyFor(direction, driver))}
                  >
                    <BookOpen className="size-3.5" />
                    <span>{t('providers.setupGuideLink')}</span>
                  </Button>
                </div>

                {createHintKey && (
                  <p className="text-xs text-muted-foreground leading-relaxed">{t(createHintKey)}</p>
                )}

                <div className="space-y-1.5">
                  <Label htmlFor="prov-name">
                    {t('providers.connectionName')}
                    <span className="text-destructive ml-0.5">*</span>
                  </Label>
                  <Input
                    id="prov-name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder={t('providers.connectionNamePlaceholder')}
                    required
                  />
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  {createFieldSpecs.map((spec) => {
                    const canGenerate =
                      direction === 'inbound' && driver === 'cloudflare' && spec.key === 'webhookSecret'
                    const val = fields[spec.key] ?? ''
                    return (
                      <div
                        key={spec.key}
                        className={cn(
                          'space-y-1.5',
                          (spec.key === 'topicArn' ||
                            spec.key === 'webhookSecret' ||
                            spec.key === 'apiKey' ||
                            spec.key === 'apiToken') &&
                            'sm:col-span-2',
                        )}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <Label htmlFor={`prov-${spec.key}`}>
                            {t(spec.labelKey)}
                            {spec.required && <span className="text-destructive ml-0.5">*</span>}
                          </Label>
                          {canGenerate && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-6 px-2 text-2xs text-primary"
                              onClick={() => {
                                setFields((prev) => ({ ...prev, [spec.key]: generateWebhookSecret() }))
                                setRevealCreateSecret(true)
                              }}
                            >
                              <Wand2 className="size-3" />
                              <span>{t('providers.generateSecret')}</span>
                            </Button>
                          )}
                        </div>
                        {spec.options ? (
                          <Select
                            value={val || spec.options[0]!.value}
                            onValueChange={(v) => setFields((prev) => ({ ...prev, [spec.key]: v }))}
                          >
                            <SelectTrigger id={`prov-${spec.key}`}>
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
                          <div className="flex items-center gap-1.5">
                            <Input
                              id={`prov-${spec.key}`}
                              type={spec.secret && !(canGenerate && revealCreateSecret) ? 'password' : 'text'}
                              value={val}
                              onChange={(e) => setFields((prev) => ({ ...prev, [spec.key]: e.target.value }))}
                              placeholder={spec.placeholder}
                              required={spec.required}
                              className={canGenerate && revealCreateSecret ? 'font-mono text-xs' : undefined}
                            />
                            {canGenerate && val && <CopyButton value={val} size="icon-sm" />}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>

                {modalTestStatus && (
                  <Alert
                    variant={
                      modalTestStatus === 'passed'
                        ? 'success'
                        : modalTestStatus === 'failed'
                          ? 'destructive'
                          : 'warning'
                    }
                  >
                    <AlertDescription>
                      {modalTestStatus === 'passed'
                        ? t('providers.testPassed')
                        : modalTestStatus === 'failed'
                          ? t('providers.testFailed')
                          : t('providers.testUnavailable')}
                    </AlertDescription>
                  </Alert>
                )}
              </div>
            </DialogBody>

            <DialogFooter className="border-t border-border/70 bg-muted/35 px-6 py-3.5">
              <div className="flex flex-wrap items-center justify-between w-full gap-2">
                {!(direction === 'inbound' && driver === 'cloudflare') ? (
                  <Button variant="outline" size="sm" onClick={handleTestUnsaved} disabled={busy}>
                    <Sparkles className="size-3.5 text-primary" />
                    <span>{t('providers.testConnection')}</span>
                  </Button>
                ) : (
                  <span />
                )}
                <div className="flex gap-2">
                  <Button variant="ghost" size="sm" onClick={() => setCreateOpen(false)}>
                    {t('common.cancel')}
                  </Button>
                  <Button type="submit" size="sm" disabled={busy}>
                    {busy ? t('common.saving') : t('common.save')}
                  </Button>
                </div>
              </div>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Self-Explanatory Cloudflare Email Worker Deployment Modal */}
      <Dialog open={Boolean(workerModal)} onOpenChange={(o) => !o && setWorkerModal(null)}>
        <DialogContent padded={false} className="max-w-2xl">
          <DialogHeader
            className="border-b border-border/70 px-6 py-4"
            icon={<ProviderBrandIcon driver="cloudflare" size="md" />}
          >
            <DialogTitle>{t('providers.workerTemplate')}</DialogTitle>
            <DialogDescription>{t('providers.workerDeployHint')}</DialogDescription>
          </DialogHeader>
          {workerModal && (
            <>
              <DialogBody className="space-y-4">
                {/* Inline Endpoint + Exact Secret & Routing Binding Instruction */}
                <div className="rounded-xl border border-border/80 bg-muted/25 p-3.5 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="eyebrow">{t('providers.webhookEndpoint')}</span>
                    <CopyButton value={webhookUrlFor(workerModal.connection) ?? ''} />
                  </div>
                  <code className="block rounded-lg border code-surface px-3 py-2 font-mono text-xs break-all text-code-accent">
                    {webhookUrlFor(workerModal.connection)}
                  </code>
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    {t('providers.nextStepHint.cloudflare')}
                  </p>
                </div>

                <Tabs defaultValue="cli">
                  <TabsList>
                    <TabsTrigger value="cli">{t('providers.workerCliTab')}</TabsTrigger>
                    <TabsTrigger value="wrangler">{t('providers.workerWranglerTab')}</TabsTrigger>
                    <TabsTrigger value="script">{t('providers.workerScriptTab')}</TabsTrigger>
                  </TabsList>
                  <TabsContent value="cli" className="space-y-2.5">
                    <pre className="rounded-xl border code-surface p-4 text-xs font-mono overflow-x-auto max-h-72">
                      {workerModal.data.cliCommands}
                    </pre>
                    <div className="flex justify-end">
                      <CopyButton value={workerModal.data.cliCommands} />
                    </div>
                  </TabsContent>
                  <TabsContent value="wrangler" className="space-y-2.5">
                    <pre className="rounded-xl border code-surface p-4 text-xs font-mono overflow-x-auto max-h-72">
                      {workerModal.data.wranglerConfig}
                    </pre>
                    <div className="flex justify-end">
                      <CopyButton value={workerModal.data.wranglerConfig} />
                    </div>
                  </TabsContent>
                  <TabsContent value="script" className="space-y-2.5">
                    <pre className="rounded-xl border code-surface p-4 text-xs font-mono overflow-x-auto max-h-72">
                      {workerModal.data.source}
                    </pre>
                    <div className="flex justify-end">
                      <CopyButton value={workerModal.data.source} label={t('providers.copyWorker')} />
                    </div>
                  </TabsContent>
                </Tabs>
              </DialogBody>

              <DialogFooter className="border-t border-border/70 bg-muted/35 px-6 py-3.5">
                <div className="flex flex-wrap items-center justify-between w-full gap-2">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setGuideKey('cloudflareInbound')}
                  >
                    <BookOpen className="size-3.5" />
                    <span>{t('providers.setupGuideLink')}</span>
                  </Button>
                  <div className="flex items-center gap-2">
                    <Button variant="outline" size="sm" asChild>
                      <a href={VERIFIED_VENDOR_LINKS.cloudflareInbound.dashboardUrl} target="_blank" rel="noreferrer">
                        <span>{t('common.openDashboard')}</span>
                        <ExternalLink className="size-3.5 opacity-70" />
                      </a>
                    </Button>
                    <Button size="sm" onClick={() => setWorkerModal(null)}>
                      {t('common.close')}
                    </Button>
                  </div>
                </div>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>

      {/* Slide-over Guided Setup Sheet */}
      <Sheet open={Boolean(guideKey)} onOpenChange={(o) => !o && setGuideKey(null)}>
        <SheetContent side="right" className="w-full sm:w-[520px] max-w-full sm:max-w-[92vw] p-0 bg-card overflow-hidden">
          <SheetTitle className="sr-only">{t('setup.guide.title')}</SheetTitle>
          {guideKey && (
            <ProviderGuidePanel
              guideKey={guideKey}
              variant="drawer"
              copyableValues={
                selectedProvider && selectedWebhookUrl && guideKeyFor(selectedProvider.direction, selectedProvider.driver) === guideKey
                  ? [{ label: t('providers.webhookEndpoint'), value: selectedWebhookUrl }]
                  : workerModal && guideKey === 'cloudflareInbound'
                    ? [{ label: t('providers.webhookEndpoint'), value: webhookUrlFor(workerModal.connection) ?? '' }]
                    : undefined
              }
            />
          )}
        </SheetContent>
      </Sheet>
    </div>
  )
}
