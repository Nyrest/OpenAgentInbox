import { useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import { BookOpen, CheckCircle2, Code2, Plug, Plus, Trash2 } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { CopyButton } from '@/components/copy-button'
import { EmptyState, PageHeader } from '@/components/page-header'
import { ProviderGuidePanel } from '@/components/provider-guide-panel'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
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

  async function handleCreate(event: FormEvent) {
    event.preventDefault()
    if (!organizationId) return
    setBusy(true)
    try {
      const cleaned: Record<string, string> = {}
      for (const [k, v] of Object.entries(fields)) {
        if (v.trim()) cleaned[k] = v.trim()
      }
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
            <Card key={p.id}>
              <CardHeader className="flex-row items-start justify-between gap-2 space-y-0">
                <div className="min-w-0">
                  <CardTitle className="text-sm truncate">{p.name}</CardTitle>
                  <CardDescription>
                    {t(`providers.drivers.${p.driver as 'cloudflare' | 'resend' | 'ses' | 'smtp' | 'imap' | 'pop3'}`)}
                  </CardDescription>
                </div>
                <Badge
                  variant={p.health === 'healthy' ? 'success' : p.health === 'unhealthy' ? 'destructive' : 'secondary'}
                >
                  {t(`common.${p.health}`)}
                </Badge>
              </CardHeader>

              <CardContent className="space-y-3.5">
                {/* Capability badges */}
                <div className="flex flex-wrap gap-1.5">
                  {p.direction === 'outbound' ? (
                    <>
                      <Badge variant={caps.supportsDeliveryEvents ? 'success' : 'outline'} className="text-[11px]">
                        {caps.supportsDeliveryEvents ? t('providers.cap.deliveryEvents') : t('providers.cap.acceptanceOnly')}
                      </Badge>
                      {Boolean(caps.supportsComplaintEvents) && (
                        <Badge variant="outline" className="text-[11px]">
                          {t('providers.cap.complaintEvents')}
                        </Badge>
                      )}
                      {Boolean(caps.supportsAttachments) && (
                        <Badge variant="outline" className="text-[11px]">
                          {t('providers.cap.attachments')}
                        </Badge>
                      )}
                    </>
                  ) : (
                    <>
                      {Boolean(caps.supportsPush) && (
                        <Badge variant="success" className="text-[11px]">
                          {t('providers.cap.push')}
                        </Badge>
                      )}
                      {Boolean(caps.supportsPolling) && (
                        <Badge variant="outline" className="text-[11px]">
                          {t('providers.cap.polling')}
                        </Badge>
                      )}
                      {caps.rawMessage === 'original' && (
                        <Badge variant="outline" className="text-[11px]">
                          {t('providers.cap.rawMime')}
                        </Badge>
                      )}
                    </>
                  )}
                </div>

                {webhookUrl && (
                  <div className="rounded-md border bg-muted/40 p-2.5 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-medium text-muted-foreground">
                        {t('providers.webhookEndpoint')}
                      </span>
                      <CopyButton value={webhookUrl} size="icon-sm" variant="ghost" />
                    </div>
                    <code className="block font-mono text-[11px] break-all">{webhookUrl}</code>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button variant="outline" size="sm" onClick={() => handleTestExisting(p)} disabled={busy}>
                      <CheckCircle2 className="size-3.5" />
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
                        <Code2 className="size-3.5" />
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
    <div className="mx-auto max-w-6xl px-4 sm:px-6 py-6 space-y-6" data-route="providers">
      <PageHeader
        title={t('providers.title')}
        description={t('providers.subtitle')}
        actions={
          <Button size="sm" onClick={() => setCreateOpen(true)} disabled={!organizationId}>
            <Plus className="size-3.5" />
            <span>{t('providers.addProvider')}</span>
          </Button>
        }
      />

      {providersQuery.isLoading ? (
        <Skeleton className="h-56 w-full" />
      ) : (
        <Tabs defaultValue="outbound">
          <TabsList>
            <TabsTrigger value="outbound">
              {t('providers.outboundTab')} ({outbound.length})
            </TabsTrigger>
            <TabsTrigger value="inbound">
              {t('providers.inboundTab')} ({inbound.length})
            </TabsTrigger>
          </TabsList>
          <TabsContent value="outbound">{renderList(outbound)}</TabsContent>
          <TabsContent value="inbound">{renderList(inbound)}</TabsContent>
        </Tabs>
      )}

      {/* Create Provider Dialog */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>{t('providers.addProvider')}</DialogTitle>
            <DialogDescription>{t('providers.subtitle')}</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreate} className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label>{t('providers.direction')}</Label>
                <Select
                  value={direction}
                  onValueChange={(v) => {
                    const nextDir = v as 'inbound' | 'outbound'
                    setDirection(nextDir)
                    setDriver(nextDir === 'inbound' ? 'cloudflare' : 'resend')
                    setFields({})
                  }}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="outbound">{t('providers.outboundTab')}</SelectItem>
                    <SelectItem value="inbound">{t('providers.inboundTab')}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label>{t('providers.driver')}</Label>
                <Select
                  value={driver}
                  onValueChange={(v) => {
                    setDriver(v)
                    setFields({})
                  }}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {(direction === 'inbound'
                      ? (['cloudflare', 'resend', 'ses', 'imap', 'pop3'] as const)
                      : (['cloudflare', 'resend', 'ses', 'smtp'] as const)
                    ).map((d) => (
                      <SelectItem key={d} value={d}>
                        {t(`providers.drivers.${d}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="prov-name">{t('providers.connectionName')}</Label>
              <Input
                id="prov-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('providers.connectionNamePlaceholder')}
                required
              />
            </div>

            {fieldSpecs.map((spec) => (
              <div key={spec.key} className="space-y-1.5">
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

            <DialogFooter className="flex-wrap justify-between">
              <Button variant="ghost" size="sm" onClick={() => setGuideKey(guideKeyFor(direction, driver))}>
                <BookOpen className="size-3.5" />
                <span>{t('providers.setupGuideLink')}</span>
              </Button>
              <div className="flex gap-2">
                <Button variant="outline" onClick={() => setCreateOpen(false)}>
                  {t('common.cancel')}
                </Button>
                <Button type="submit" disabled={busy}>
                  {busy ? t('common.saving') : t('common.save')}
                </Button>
              </div>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Cloudflare Email Worker Deployment Modal */}
      <Dialog open={Boolean(workerModal)} onOpenChange={(o) => !o && setWorkerModal(null)}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{t('providers.workerTemplate')}</DialogTitle>
            <DialogDescription>{t('providers.workerDeployHint')}</DialogDescription>
          </DialogHeader>
          {workerModal && (
            <Tabs defaultValue="cli">
              <TabsList>
                <TabsTrigger value="cli">{t('providers.workerCliTab')}</TabsTrigger>
                <TabsTrigger value="wrangler">{t('providers.workerWranglerTab')}</TabsTrigger>
                <TabsTrigger value="script">{t('providers.workerScriptTab')}</TabsTrigger>
              </TabsList>
              <TabsContent value="cli" className="space-y-2.5">
                <pre className="rounded-md border bg-muted/50 p-3 text-xs font-mono overflow-x-auto max-h-80">
                  {workerModal.cliCommands}
                </pre>
                <div className="flex justify-end">
                  <CopyButton value={workerModal.cliCommands} />
                </div>
              </TabsContent>
              <TabsContent value="wrangler" className="space-y-2.5">
                <pre className="rounded-md border bg-muted/50 p-3 text-xs font-mono overflow-x-auto max-h-80">
                  {workerModal.wranglerConfig}
                </pre>
                <div className="flex justify-end">
                  <CopyButton value={workerModal.wranglerConfig} />
                </div>
              </TabsContent>
              <TabsContent value="script" className="space-y-2.5">
                <pre className="rounded-md border bg-muted/50 p-3 text-xs font-mono overflow-x-auto max-h-80">
                  {workerModal.source}
                </pre>
                <div className="flex justify-end">
                  <CopyButton value={workerModal.source} label={t('providers.copyWorker')} />
                </div>
              </TabsContent>
            </Tabs>
          )}
        </DialogContent>
      </Dialog>

      {/* Slide-over Guided Setup Sheet */}
      <Sheet open={Boolean(guideKey)} onOpenChange={(o) => !o && setGuideKey(null)}>
        <SheetContent side="right" className="w-full sm:w-[460px] max-w-[95vw] overflow-y-auto p-4 bg-background">
          <SheetTitle className="sr-only">{t('setup.guide.title')}</SheetTitle>
          {guideKey && <ProviderGuidePanel guideKey={guideKey} />}
        </SheetContent>
      </Sheet>
    </div>
  )
}
