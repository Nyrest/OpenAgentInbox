import { useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import {
  ArrowDownLeft,
  ArrowUpRight,
  BookOpen,
  CheckCircle2,
  Code2,
  Plug,
  Plus,
  Sparkles,
  Trash2,
} from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { ProviderBrandIcon, StatusPulse } from '@/components/brand-icons'
import { CopyButton } from '@/components/copy-button'
import { EmptyState, PageHeader } from '@/components/page-header'
import { ProviderGuidePanel } from '@/components/provider-guide-panel'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useToast } from '@/components/ui/toast'
import {
  guideKeyFor,
  INBOUND_DRIVER_FIELDS,
  OUTBOUND_DRIVER_FIELDS,
  type GuideKey,
} from '@/lib/vendor-guides'
import { useWorkspace } from '@/lib/workspace'
import {
  createProviderConnection,
  deleteProviderConnection,
  getCloudflareEmailWorker,
  listProviderConnections,
  testProviderConnection,
} from '@/server/providers.functions'

export const Route = createFileRoute('/_app/providers')({
  component: ProvidersPage,
})

function ProvidersPage() {
  const { t } = useTranslation()
  const { notify } = useToast()
  const { organizationId } = useWorkspace()
  const queryClient = useQueryClient()

  const [createOpen, setCreateOpen] = useState(false)
  const [direction, setDirection] = useState<'inbound' | 'outbound'>('outbound')
  const [driver, setDriver] = useState<string>('resend')
  const [name, setName] = useState('')
  const [fields, setFields] = useState<Record<string, string>>({})
  const [modalTestStatus, setModalTestStatus] = useState<'passed' | 'failed' | 'unavailable' | null>(null)
  const [busy, setBusy] = useState(false)
  const [guideKey, setGuideKey] = useState<GuideKey | null>(null)
  const [workerModal, setWorkerModal] = useState<Awaited<ReturnType<typeof getCloudflareEmailWorker>> | null>(null)

  const providersQuery = useQuery({
    queryKey: ['providers', organizationId],
    enabled: Boolean(organizationId),
    queryFn: () => listProviderConnections({ data: { organizationId: organizationId! } }),
  })

  const providers = providersQuery.data ?? []
  const inbound = providers.filter((p) => p.direction === 'inbound')
  const outbound = providers.filter((p) => p.direction === 'outbound')

  const fieldSpecs = direction === 'inbound' ? (INBOUND_DRIVER_FIELDS[driver] ?? []) : (OUTBOUND_DRIVER_FIELDS[driver] ?? [])
  const origin = typeof window !== 'undefined' ? window.location.origin : ''

  function webhookUrlFor(p: (typeof providers)[number]) {
    if (p.direction === 'inbound' && p.driver === 'cloudflare') return `${origin}/webhooks/inbound/cloudflare/${p.id}`
    if (p.direction === 'inbound' && p.driver === 'resend') return `${origin}/webhooks/inbound/resend/${p.id}`
    if (p.direction === 'outbound' && p.driver === 'resend') return `${origin}/webhooks/events/resend/${p.id}`
    if (p.driver === 'ses') return `${origin}/webhooks/inbound/ses/${p.id}`
    return null
  }

  function cleanedFields() {
    const cleaned: Record<string, string> = {}
    for (const [k, v] of Object.entries(fields)) {
      if (v.trim()) cleaned[k] = v.trim()
    }
    return cleaned
  }

  async function handleTestUnsaved() {
    if (!organizationId) return
    setBusy(true)
    setModalTestStatus(null)
    try {
      const res = await testProviderConnection({
        data: { organizationId, configuration: { direction, driver, fields: cleanedFields() } },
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
      const cleaned = cleanedFields()
      await createProviderConnection({
        data: {
          organizationId,
          connection:
            direction === 'inbound'
              ? { direction: 'inbound', driver: driver as 'cloudflare' | 'resend' | 'ses' | 'imap' | 'pop3', name: name.trim(), fields: cleaned }
              : { direction: 'outbound', driver: driver as 'cloudflare' | 'resend' | 'ses' | 'smtp', name: name.trim(), fields: cleaned },
        },
      })
      void queryClient.invalidateQueries({ queryKey: ['providers', organizationId] })
      setCreateOpen(false)
      setName('')
      setFields({})
      setModalTestStatus(null)
      notify(t('common.savedSuccessfully'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  async function handleTestExisting(p: (typeof providers)[number]) {
    if (!organizationId) return
    setBusy(true)
    try {
      const res = await testProviderConnection({
        data: { organizationId, connectionId: p.id, configuration: {} },
      })
      void queryClient.invalidateQueries({ queryKey: ['providers', organizationId] })
      notify(
        res.status === 'passed'
          ? t('providers.testPassed')
          : res.status === 'unavailable'
            ? t('providers.testUnavailable')
            : t('providers.testFailed'),
        res.status === 'passed' ? 'success' : res.status === 'failed' ? 'error' : 'default',
      )
    } catch {
      notify(t('providers.testFailed'), 'error')
    } finally {
      setBusy(false)
    }
  }

  function renderList(list: typeof providers) {
    if (list.length === 0) {
      return (
        <EmptyState
          icon={Plug}
          tone="orange"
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
      <div className="grid gap-4 md:grid-cols-2">
        {list.map((p) => {
          const webhookUrl = webhookUrlFor(p)
          const caps = p.capabilities as Record<string, unknown>
          return (
            <Card key={p.id} className="card-interactive">
              <CardHeader className="flex-row items-start justify-between gap-3 space-y-0">
                <div className="flex items-center gap-3 min-w-0">
                  <ProviderBrandIcon driver={p.driver} size="md" />
                  <div className="min-w-0">
                    <CardTitle className="text-sm font-semibold truncate">{p.name}</CardTitle>
                    <CardDescription className="truncate">
                      {t(`providers.drivers.${p.driver as 'cloudflare' | 'resend' | 'ses' | 'smtp' | 'imap' | 'pop3'}`)}
                    </CardDescription>
                  </div>
                </div>
                <StatusPulse
                  tone={p.health === 'healthy' ? 'healthy' : p.health === 'unhealthy' ? 'error' : 'neutral'}
                  label={t(`common.${p.health}`)}
                />
              </CardHeader>

              <CardContent className="space-y-4">
                <div className="flex flex-wrap gap-1.5">
                  {p.direction === 'outbound' ? (
                    <>
                      <Badge variant={caps.supportsDeliveryEvents ? 'success' : 'secondary'}>
                        {caps.supportsDeliveryEvents ? t('providers.cap.deliveryEvents') : t('providers.cap.acceptanceOnly')}
                      </Badge>
                      {Boolean(caps.supportsComplaintEvents) && (
                        <Badge variant="info">{t('providers.cap.complaintEvents')}</Badge>
                      )}
                      {Boolean(caps.supportsAttachments) && (
                        <Badge variant="outline">{t('providers.cap.attachments')}</Badge>
                      )}
                    </>
                  ) : (
                    <>
                      {Boolean(caps.supportsPush) && <Badge variant="success">{t('providers.cap.push')}</Badge>}
                      {Boolean(caps.supportsPolling) && <Badge variant="info">{t('providers.cap.polling')}</Badge>}
                      {caps.rawMessage === 'original' && <Badge variant="violet">{t('providers.cap.rawMime')}</Badge>}
                    </>
                  )}
                </div>

                {webhookUrl && (
                  <div className="rounded-xl border code-surface p-3 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-medium text-slate-400">
                        {t('providers.webhookEndpoint')}
                      </span>
                      <CopyButton
                        value={webhookUrl}
                        size="icon-sm"
                        variant="ghost"
                        className="text-slate-300 hover:bg-white/10 hover:text-white"
                      />
                    </div>
                    <code className="block font-mono text-[11px] break-all text-cyan-200">{webhookUrl}</code>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-border/60">
                  <div className="flex flex-wrap items-center gap-1.5 pt-2">
                    <Button variant="outline" size="sm" onClick={() => handleTestExisting(p)} disabled={busy}>
                      <CheckCircle2 className="size-3.5 text-emerald-500" />
                      <span>{t('providers.testConnection')}</span>
                    </Button>
                    {p.direction === 'inbound' && p.driver === 'cloudflare' && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={async () => {
                          if (!organizationId) return
                          try {
                            const res = await getCloudflareEmailWorker({ data: { organizationId, connectionId: p.id } })
                            setWorkerModal(res)
                          } catch (err) {
                            notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
                          }
                        }}
                      >
                        <Code2 className="size-3.5 text-orange-500" />
                        <span>Worker</span>
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setGuideKey(guideKeyFor(p.direction, p.driver))}
                    >
                      <BookOpen className="size-3.5" />
                      <span>{t('providers.setupGuideLink')}</span>
                    </Button>
                  </div>

                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="mt-2"
                    onClick={async () => {
                      if (!organizationId || !window.confirm(t('providers.deleteConfirm', { name: p.name }))) return
                      try {
                        await deleteProviderConnection({ data: { organizationId, connectionId: p.id } })
                        void queryClient.invalidateQueries({ queryKey: ['providers', organizationId] })
                        notify(t('common.deletedSuccessfully'), 'success')
                      } catch (err) {
                        notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
                      }
                    }}
                  >
                    <Trash2 className="size-4 text-destructive" />
                  </Button>
                </div>
              </CardContent>
            </Card>
          )
        })}
      </div>
    )
  }

  return (
    <div className="mx-auto max-w-6xl px-4 sm:px-6 py-6 space-y-6 animate-page-in" data-route="providers">
      <PageHeader
        icon={Plug}
        tone="orange"
        title={t('providers.title')}
        description={t('providers.subtitle')}
        actions={
          <Button
            size="sm"
            onClick={() => {
              setModalTestStatus(null)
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
        <div className="grid gap-4 md:grid-cols-2">
          <Skeleton className="h-52 w-full rounded-xl" />
          <Skeleton className="h-52 w-full rounded-xl" />
        </div>
      ) : (
        <Tabs defaultValue="outbound">
          <TabsList>
            <TabsTrigger value="outbound">
              <ArrowUpRight className="size-3.5 text-indigo-500" />
              <span>{t('providers.outboundTab')}</span>
              <Badge variant="secondary" className="ml-0.5 px-1.5 py-0 text-[10px]">
                {outbound.length}
              </Badge>
            </TabsTrigger>
            <TabsTrigger value="inbound">
              <ArrowDownLeft className="size-3.5 text-cyan-500" />
              <span>{t('providers.inboundTab')}</span>
              <Badge variant="secondary" className="ml-0.5 px-1.5 py-0 text-[10px]">
                {inbound.length}
              </Badge>
            </TabsTrigger>
          </TabsList>
          <TabsContent value="outbound">{renderList(outbound)}</TabsContent>
          <TabsContent value="inbound">{renderList(inbound)}</TabsContent>
        </Tabs>
      )}

      {/* Visual Card-Picker Add Provider Modal */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent padded={false} className="max-w-2xl">
          <DialogHeader
            className="border-b bg-muted/30 px-6 py-4"
            icon={<ProviderBrandIcon driver={driver} size="md" />}
          >
            <DialogTitle>{t('providers.addProvider')}</DialogTitle>
            <DialogDescription>{t('providers.subtitle')}</DialogDescription>
          </DialogHeader>

          <form onSubmit={handleCreate} className="flex flex-col min-h-0 flex-1">
            <DialogBody className="space-y-5">
              {/* Direction Visual Cards */}
              <div className="grid grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={() => {
                    setDirection('outbound')
                    setDriver('resend')
                    setFields({})
                    setModalTestStatus(null)
                  }}
                  className={`flex items-start gap-3 rounded-xl border p-3 text-left transition-all cursor-pointer ${
                    direction === 'outbound'
                      ? 'border-primary bg-primary/8 ring-1 ring-primary/25 shadow-2xs'
                      : 'border-border hover:border-primary/35 hover:bg-muted/40'
                  }`}
                >
                  <div className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg bg-indigo-500/15 text-indigo-600 dark:text-indigo-300">
                    <ArrowUpRight className="size-4" />
                  </div>
                  <div className="min-w-0">
                    <p className="text-xs font-semibold">{t('providers.outboundTab')}</p>
                    <p className="text-[11px] text-muted-foreground mt-0.5 leading-snug">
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
                    setModalTestStatus(null)
                  }}
                  className={`flex items-start gap-3 rounded-xl border p-3 text-left transition-all cursor-pointer ${
                    direction === 'inbound'
                      ? 'border-primary bg-primary/8 ring-1 ring-primary/25 shadow-2xs'
                      : 'border-border hover:border-primary/35 hover:bg-muted/40'
                  }`}
                >
                  <div className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg bg-cyan-500/15 text-cyan-600 dark:text-cyan-300">
                    <ArrowDownLeft className="size-4" />
                  </div>
                  <div className="min-w-0">
                    <p className="text-xs font-semibold">{t('providers.inboundTab')}</p>
                    <p className="text-[11px] text-muted-foreground mt-0.5 leading-snug">
                      {t('providers.inboundDesc')}
                    </p>
                  </div>
                </button>
              </div>

              {/* Provider Brand Picker Grid */}
              <div className="space-y-2">
                <Label>{t('providers.chooseProvider')}</Label>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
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
                          setModalTestStatus(null)
                        }}
                        className={`flex items-center gap-2.5 rounded-xl border p-2.5 text-left transition-all cursor-pointer ${
                          selected
                            ? 'border-primary bg-primary/8 ring-1 ring-primary/25 shadow-2xs'
                            : 'border-border bg-background hover:border-primary/35 hover:bg-muted/40'
                        }`}
                      >
                        <ProviderBrandIcon driver={d} size="sm" />
                        <span className="text-xs font-semibold truncate">{t(`providers.drivers.${d}`)}</span>
                      </button>
                    )
                  })}
                </div>
              </div>

              {/* Credentials Section */}
              <div className="space-y-3.5 rounded-xl border bg-muted/20 p-4">
                <div className="flex items-center justify-between gap-2">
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
                  {fieldSpecs.map((spec) => (
                    <div
                      key={spec.key}
                      className={`space-y-1.5 ${spec.key === 'topicArn' || spec.key === 'webhookSecret' || spec.key === 'apiKey' || spec.key === 'apiToken' ? 'sm:col-span-2' : ''}`}
                    >
                      <Label htmlFor={`prov-${spec.key}`}>
                        {t(spec.labelKey)}
                        {spec.required && <span className="text-destructive ml-0.5">*</span>}
                      </Label>
                      {spec.options ? (
                        <Select
                          value={fields[spec.key] ?? spec.options[0]!.value}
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
                        <Input
                          id={`prov-${spec.key}`}
                          type={spec.secret ? 'password' : 'text'}
                          value={fields[spec.key] ?? ''}
                          onChange={(e) => setFields((prev) => ({ ...prev, [spec.key]: e.target.value }))}
                          placeholder={spec.placeholder}
                          required={spec.required}
                        />
                      )}
                    </div>
                  ))}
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

            <DialogFooter className="border-t bg-muted/20 px-6 py-3.5">
              <div className="flex flex-wrap items-center justify-between w-full gap-2">
                <Button variant="outline" size="sm" onClick={handleTestUnsaved} disabled={busy}>
                  <Sparkles className="size-3.5 text-primary" />
                  <span>{t('providers.testConnection')}</span>
                </Button>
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

      {/* Branded Cloudflare Email Worker Deployment Modal */}
      <Dialog open={Boolean(workerModal)} onOpenChange={(o) => !o && setWorkerModal(null)}>
        <DialogContent padded={false} className="max-w-2xl">
          <DialogHeader
            className="border-b bg-muted/30 px-6 py-4"
            icon={<ProviderBrandIcon driver="cloudflare" size="md" />}
          >
            <DialogTitle>{t('providers.workerTemplate')}</DialogTitle>
            <DialogDescription>{t('providers.workerDeployHint')}</DialogDescription>
          </DialogHeader>
          {workerModal && (
            <DialogBody>
              <Tabs defaultValue="cli">
                <TabsList>
                  <TabsTrigger value="cli">{t('providers.workerCliTab')}</TabsTrigger>
                  <TabsTrigger value="wrangler">{t('providers.workerWranglerTab')}</TabsTrigger>
                  <TabsTrigger value="script">{t('providers.workerScriptTab')}</TabsTrigger>
                </TabsList>
                <TabsContent value="cli" className="space-y-2.5">
                  <pre className="rounded-xl border code-surface p-4 text-xs font-mono overflow-x-auto max-h-80">
                    {workerModal.cliCommands}
                  </pre>
                  <div className="flex justify-end">
                    <CopyButton value={workerModal.cliCommands} />
                  </div>
                </TabsContent>
                <TabsContent value="wrangler" className="space-y-2.5">
                  <pre className="rounded-xl border code-surface p-4 text-xs font-mono overflow-x-auto max-h-80">
                    {workerModal.wranglerConfig}
                  </pre>
                  <div className="flex justify-end">
                    <CopyButton value={workerModal.wranglerConfig} />
                  </div>
                </TabsContent>
                <TabsContent value="script" className="space-y-2.5">
                  <pre className="rounded-xl border code-surface p-4 text-xs font-mono overflow-x-auto max-h-80">
                    {workerModal.source}
                  </pre>
                  <div className="flex justify-end">
                    <CopyButton value={workerModal.source} label={t('providers.copyWorker')} />
                  </div>
                </TabsContent>
              </Tabs>
            </DialogBody>
          )}
        </DialogContent>
      </Dialog>

      {/* Slide-over Guided Setup Sheet */}
      <Sheet open={Boolean(guideKey)} onOpenChange={(o) => !o && setGuideKey(null)}>
        <SheetContent side="right" className="w-full sm:w-[480px] max-w-[95vw] overflow-y-auto p-4 bg-background">
          <SheetTitle className="sr-only">{t('setup.guide.title')}</SheetTitle>
          {guideKey && <ProviderGuidePanel guideKey={guideKey} />}
        </SheetContent>
      </Sheet>
    </div>
  )
}
