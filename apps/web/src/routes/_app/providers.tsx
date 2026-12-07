import { useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute, Link } from '@tanstack/react-router'
import { BookOpen, CheckCircle2, ChevronRight, ExternalLink, Pencil, Plug, Plus, Sparkles, Trash2, Wand2, Webhook } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { ProviderBrandIcon, StatusPulse } from '@/components/brand-icons'
import { CopyButton } from '@/components/copy-button'
import { EmptyState, PageHeader } from '@/components/page-header'
import { ProviderCapabilityBadges } from '@/components/provider-capability-badges'
import { ProviderFields } from '@/components/provider-fields'
import { ProviderGuidePanel } from '@/components/provider-guide-panel'
import { CloudflareSetupDialog, ProviderChooserDialog, ProviderChooserGrid, SesSetupDialog } from '@/components/provider-setup'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardDescription, CardTitle } from '@/components/ui/card'
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useToast } from '@/components/ui/toast'
import { cn } from '@/lib/utils'
import { MAIL_PROVIDER_FIELD_GROUPS, VERIFIED_VENDOR_LINKS, type MailProviderDriver } from '@/lib/vendor-guides'
import { useWorkspace } from '@/lib/workspace'
import { createProviderConnection, deleteProviderConnection, listProviderConnections, testProviderConnection, updateProviderConnection } from '@/server/providers.functions'

export const Route = createFileRoute('/_app/providers')({ component: ProvidersPage })

type ProviderRow = Awaited<ReturnType<typeof listProviderConnections>>[number]
type TestStatus = Awaited<ReturnType<typeof testProviderConnection>>['status']
type ProviderForm = { driver: MailProviderDriver; name: string; fields: Record<string, string> }

function domainNames(provider: ProviderRow) {
  return [...new Map(provider.domains.map(({ id, name }) => [id, name])).values()]
}

const TEST_STATUS = {
  passed: { label: 'providers.testPassed', alert: 'success', toast: 'success' },
  failed: { label: 'providers.testFailed', alert: 'destructive', toast: 'error' },
  unavailable: { label: 'providers.testUnavailable', alert: 'warning', toast: 'default' },
} as const

function TestResult({ status }: { status: TestStatus | null }) {
  const { t } = useTranslation()
  if (!status) return null
  return (
    <Alert variant={TEST_STATUS[status].alert} role="status">
      <AlertDescription>{t(TEST_STATUS[status].label)}</AlertDescription>
    </Alert>
  )
}

function ProviderStatus({ provider }: { provider: ProviderRow }) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <StatusPulse
        tone={provider.health === 'healthy' ? 'healthy' : provider.health === 'unhealthy' ? 'error' : 'neutral'}
        label={t(provider.needsSetup ? 'common.notConfigured' : `common.${provider.health}`)}
      />
      {!provider.enabled && <Badge variant="secondary">{t('common.disabled')}</Badge>}
    </div>
  )
}

function DomainUsage({ names }: { names: string[] }) {
  const { t, i18n } = useTranslation()
  if (!names.length) return <p className="text-xs text-muted-foreground">{t('providers.unused')}</p>
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span tabIndex={0} className="text-xs text-muted-foreground">
          {t('providers.usedBy', { count: names.length })}
        </span>
      </TooltipTrigger>
      <TooltipContent className="break-words">{new Intl.ListFormat(i18n.language).format(names)}</TooltipContent>
    </Tooltip>
  )
}

function ProvidersPage() {
  const { t, i18n } = useTranslation()
  const { notify } = useToast()
  const { organizationId } = useWorkspace()
  const queryClient = useQueryClient()
  const queryKey = ['providers', organizationId]
  const refreshProviders = () => queryClient.invalidateQueries({ queryKey })

  const [chooserOpen, setChooserOpen] = useState(false)
  const [create, setCreate] = useState<ProviderForm | null>(null)
  const [createTestStatus, setCreateTestStatus] = useState<TestStatus | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [createdId, setCreatedId] = useState<string | null>(null)
  const [detailTab, setDetailTab] = useState<'overview' | 'edit'>('overview')
  const [editName, setEditName] = useState('')
  const [editEnabled, setEditEnabled] = useState(true)
  const [editFields, setEditFields] = useState<Record<string, string>>({})
  const [editTestStatus, setEditTestStatus] = useState<TestStatus | null>(null)
  const [removeOpen, setRemoveOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [guide, setGuide] = useState<{ driver: MailProviderDriver; webhookUrl?: string } | null>(null)
  const [cloudflareSetup, setCloudflareSetup] = useState<{ connectionId?: string } | null>(null)
  const [sesSetupOpen, setSesSetupOpen] = useState(false)

  const providersQuery = useQuery({
    queryKey,
    enabled: Boolean(organizationId),
    queryFn: () => listProviderConnections({ data: { organizationId: organizationId! } }),
  })
  const providers = providersQuery.data ?? []
  const selected = providers.find((provider) => provider.id === selectedId)
  const selectedNames = selected ? domainNames(selected) : []
  const selectedWebhook = selected?.webhookUrl
  const setupManaged = selected?.id === `setup-mail-${organizationId}`
  const publicFields = selected ? MAIL_PROVIDER_FIELD_GROUPS[selected.driver]
    .flatMap((group) => group.fields)
    .filter((field) => !field.secret && selected.fields[field.key]) : []

  function chooseDriver(driver: MailProviderDriver) {
    setChooserOpen(false)
    setCreateTestStatus(null)
    setCreate({ driver, name: '', fields: {} })
  }

  function openDetail(provider: ProviderRow, tab: 'overview' | 'edit' = 'overview') {
    setSelectedId(provider.id)
    setCreatedId(null)
    setDetailTab(tab)
    setRemoveOpen(false)
    setEditName(provider.name)
    setEditEnabled(provider.enabled)
    setEditFields({})
    setEditTestStatus(null)
  }

  function closeDetail() {
    setSelectedId(null)
    setCreatedId(null)
    setRemoveOpen(false)
  }

  function createFields(fields: Record<string, string>) {
    return Object.fromEntries(Object.entries(fields)
      .map(([key, value]) => [key, value.trim()] as const)
      .filter(([, value]) => value))
  }

  function changedFields(provider: ProviderRow) {
    return Object.fromEntries(Object.entries(editFields)
      .map(([key, value]) => [key, value.trim()] as const)
      .filter(([key, value]) => value !== (provider.fields[key] ?? '')))
  }

  async function testUnsaved() {
    if (!organizationId || !create) return
    setBusy(true)
    setCreateTestStatus(null)
    try {
      const { status } = await testProviderConnection({
        data: { organizationId, configuration: { driver: create.driver, fields: createFields(create.fields) } },
      })
      setCreateTestStatus(status)
    } catch {
      setCreateTestStatus('failed')
    } finally {
      setBusy(false)
    }
  }

  async function saveNew(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!organizationId || !create || !create.name.trim() || busy) return
    setBusy(true)
    try {
      const provider = await createProviderConnection({
        data: { organizationId, connection: { driver: create.driver, name: create.name.trim(), fields: createFields(create.fields) } },
      })
      setCreate(null)
      setDetailTab('overview')
      setSelectedId(provider.id)
      setCreatedId(provider.id)
      await refreshProviders()
      notify(t('common.savedSuccessfully'), 'success')
    } catch (error) {
      notify(error instanceof Error ? error.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  async function testExisting(provider: ProviderRow, editing = false) {
    if (!organizationId) return
    const fields = editing ? changedFields(provider) : {}
    const testingChanges = Object.keys(fields).length > 0
    setBusy(true)
    if (editing) setEditTestStatus(null)
    try {
      const { status } = await testProviderConnection({
        data: { organizationId, connectionId: provider.id, configuration: testingChanges ? { fields } : {} },
      })
      if (!testingChanges) await refreshProviders()
      if (editing) setEditTestStatus(status)
      else notify(t(TEST_STATUS[status].label), TEST_STATUS[status].toast)
    } catch {
      if (editing) setEditTestStatus('failed')
      else notify(t('providers.testFailed'), 'error')
    } finally {
      setBusy(false)
    }
  }

  async function updateProvider(provider: ProviderRow, changes: { name?: string; enabled?: boolean; fields?: Record<string, string> }) {
    if (!organizationId) return
    setBusy(true)
    try {
      await updateProviderConnection({ data: { organizationId, connectionId: provider.id, changes } })
      await refreshProviders()
      setDetailTab('overview')
      notify(t('common.savedSuccessfully'), 'success')
    } catch (error) {
      notify(error instanceof Error ? error.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  function saveEdit(event: FormEvent<HTMLFormElement>, provider: ProviderRow) {
    event.preventDefault()
    const name = editName.trim()
    if (!name || busy) return
    const fields = changedFields(provider)
    const changes = {
      ...(name !== provider.name && { name }),
      ...(editEnabled !== provider.enabled && { enabled: editEnabled }),
      ...(!setupManaged && Object.keys(fields).length > 0 && { fields }),
    }
    if (Object.keys(changes).length) void updateProvider(provider, changes)
    else setDetailTab('overview')
  }

  async function removeProvider(provider: ProviderRow) {
    if (!organizationId || provider.domains.length || busy) return
    setBusy(true)
    try {
      await deleteProviderConnection({ data: { organizationId, connectionId: provider.id } })
      closeDetail()
      await refreshProviders()
      notify(t('common.deletedSuccessfully'), 'success')
    } catch (error) {
      await refreshProviders()
      setRemoveOpen(false)
      notify(error instanceof Error ? error.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  function guideButton(driver: MailProviderDriver, webhookUrl?: string) {
    return (
      <Button variant="ghost" size="sm" onClick={() => setGuide({ driver, webhookUrl })}>
        <BookOpen className="size-3.5" />
        <span>{t('providers.setupGuideLink')}</span>
      </Button>
    )
  }

  function removeButton() {
    const blocked = selectedNames.length > 0
    const button = (
      <Button
        variant="ghost"
        size="sm"
        disabled={busy || blocked}
        className="text-destructive hover:text-destructive hover:bg-destructive-soft"
        onClick={() => setRemoveOpen(true)}
      >
        <Trash2 className="size-3.5" />
        <span>{t('common.remove')}</span>
      </Button>
    )
    if (!blocked) return button
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span tabIndex={0} className="inline-flex">{button}</span>
        </TooltipTrigger>
        <TooltipContent className="break-words">
          {t('providers.removeBlocked', { domains: new Intl.ListFormat(i18n.language).format(selectedNames) })}
        </TooltipContent>
      </Tooltip>
    )
  }

  return (
    <div className="workspace-page animate-page-in" data-route="providers">
      <PageHeader
        icon={Plug}
        title={t('providers.title')}
        description={t('providers.subtitle')}
        actions={
          <Button size="sm" onClick={() => setChooserOpen(true)} disabled={!organizationId}>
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
      ) : providers.length === 0 ? (
        <div className="space-y-4">
          <EmptyState icon={Plug} title={t('providers.emptyTitle')} description={t('providerSetup.chooserDescription')} />
          {organizationId && <ProviderChooserGrid onChoose={chooseDriver} />}
        </div>
      ) : (
        <div className="grid gap-4 grid-cols-[repeat(auto-fill,minmax(min(100%,320px),1fr))]">
          {providers.map((provider) => (
            <Card
              key={provider.id}
              role="button"
              tabIndex={0}
              onClick={() => openDetail(provider)}
              onKeyDown={(event) => {
                if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
                  event.preventDefault()
                  openDetail(provider)
                }
              }}
              className={cn(
                'card-interactive group cursor-pointer gap-0 p-0 overflow-hidden min-w-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                !provider.enabled && 'opacity-75',
              )}
            >
              <div className="p-4 sm:p-5 space-y-3 flex-1 min-w-0">
                <div className="flex flex-wrap items-start justify-between gap-2.5">
                  <div className="flex items-center gap-3 min-w-0 flex-1">
                    <ProviderBrandIcon driver={provider.driver} />
                    <div className="min-w-0 flex-1">
                      <CardTitle className="truncate">{provider.name}</CardTitle>
                      <CardDescription className="truncate mt-0.5">
                        {t(`providers.drivers.${provider.driver}`)}
                      </CardDescription>
                    </div>
                  </div>
                  <ProviderStatus provider={provider} />
                </div>
                <ProviderCapabilityBadges capabilities={provider.capabilities} />
                <DomainUsage names={domainNames(provider)} />
              </div>
              <div className="flex items-center justify-between gap-2 border-t border-border/70 bg-muted/25 px-4 py-2.5">
                <div className="flex items-center gap-1" onClick={(event) => event.stopPropagation()}>
                  <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={() => openDetail(provider, 'edit')}>
                    <Pencil className="size-3" />
                    <span>{t('common.edit')}</span>
                  </Button>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        className="size-7"
                        disabled={busy}
                        aria-label={t('providers.testConnection')}
                        onClick={() => void testExisting(provider)}
                      >
                        <CheckCircle2 className="size-3.5" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>{t('providers.testConnection')}</TooltipContent>
                  </Tooltip>
                </div>
                <span className="inline-flex items-center gap-0.5 text-xs font-medium text-muted-foreground shrink-0 transition-colors group-hover:text-primary">
                  <span>{t('providers.details')}</span>
                  <ChevronRight className="size-3.5 transition-transform group-hover:translate-x-0.5" />
                </span>
              </div>
            </Card>
          ))}
        </div>
      )}

      <Dialog open={Boolean(selected)} onOpenChange={(open) => !open && closeDetail()}>
        <DialogContent padded={false} className="max-w-xl">
          {selected && (
            <>
              <div className="border-b border-border/70 px-6 py-4 space-y-3">
                <DialogHeader icon={<ProviderBrandIcon driver={selected.driver} />}>
                  <div className="flex flex-wrap items-center gap-2">
                    <DialogTitle>{selected.name}</DialogTitle>
                    <ProviderStatus provider={selected} />
                  </div>
                  <DialogDescription>{t(`providers.drivers.${selected.driver}`)}</DialogDescription>
                </DialogHeader>
                <div className="inline-flex rounded-xl border border-border/60 bg-muted/80 p-1 gap-0.5">
                  {(['overview', 'edit'] as const).map((tab) => (
                    <button
                      key={tab}
                      type="button"
                      aria-pressed={detailTab === tab}
                      onClick={() => tab === 'overview' ? setDetailTab(tab) : openDetail(selected, tab)}
                      className={cn(
                        'inline-flex items-center gap-1.5 rounded-lg px-3 py-1 text-xs font-medium transition-colors cursor-pointer',
                        detailTab === tab
                          ? 'bg-card text-foreground ring-1 ring-border/75 font-semibold'
                          : 'text-muted-foreground hover:text-foreground',
                      )}
                    >
                      {tab === 'edit' && <Pencil className="size-3" />}
                      {t(`providers.${tab}Tab`)}
                    </button>
                  ))}
                </div>
              </div>

              {detailTab === 'overview' ? (
                <>
                  <DialogBody>
                    <div className="flex items-center gap-3 rounded-xl border border-border/80 bg-muted/25 px-4 py-3">
                      <Switch
                        id="detail-provider-enabled"
                        checked={selected.enabled}
                        disabled={busy}
                        onCheckedChange={(enabled) => void updateProvider(selected, { enabled })}
                      />
                      <div className="space-y-0.5">
                        <Label htmlFor="detail-provider-enabled">{t('providers.enabledLabel')}</Label>
                        <p className="text-xs text-muted-foreground">
                          {selected.enabled ? t('common.enabled') : t('common.disabled')}
                        </p>
                      </div>
                    </div>
                    <ProviderCapabilityBadges capabilities={selected.capabilities} />
                    <DomainUsage names={selectedNames} />

                    <div className="rounded-xl border border-border/80 bg-muted/20 p-4 space-y-3">
                      {selectedWebhook && (
                        <>
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5">
                              <Webhook className="size-3.5 text-primary" />
                              <p className="eyebrow text-foreground">{t('providers.webhookEndpoint')}</p>
                            </div>
                            <CopyButton value={selectedWebhook} />
                          </div>
                          <div className="rounded-xl border code-surface px-3.5 py-2.5">
                            <code className="block font-mono text-xs break-all text-code-accent">{selectedWebhook}</code>
                          </div>
                          <p className="text-xs text-muted-foreground leading-relaxed">{t('providers.webhookHint')}</p>
                        </>
                      )}
                      <div className="flex flex-wrap items-center gap-2">
                        {selected.driver === 'cloudflare' && !setupManaged && (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={busy}
                            onClick={() => setCloudflareSetup({ connectionId: selected.id })}
                          >
                            <Wand2 className="size-3.5" />
                            <span>{t(selected.capabilities.receive ? 'providers.repairSetup' : 'providers.automaticSetup')}</span>
                          </Button>
                        )}
                        {VERIFIED_VENDOR_LINKS[selected.driver].dashboardUrl && (
                          <Button variant="outline" size="sm" asChild>
                            <a href={VERIFIED_VENDOR_LINKS[selected.driver].dashboardUrl} target="_blank" rel="noreferrer">
                              <span>{t('common.openDashboard')}</span>
                              <ExternalLink className="size-3.5 opacity-70" />
                            </a>
                          </Button>
                        )}
                        {guideButton(selected.driver, selectedWebhook)}
                      </div>
                    </div>
                    {publicFields.length > 0 && (
                      <div className="rounded-xl border border-border/80 divide-y divide-border/70">
                        {publicFields.map((field) => (
                          <div key={field.key} className="flex items-center justify-between gap-3 px-4 py-2.5 text-xs">
                            <span className="text-muted-foreground">{t(field.labelKey)}</span>
                            <span className="font-mono font-medium text-foreground truncate">{selected.fields[field.key]}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </DialogBody>

                  <DialogFooter className="border-t border-border/70 bg-muted/35 px-6 py-3.5">
                    <div className="flex flex-wrap items-center justify-between w-full gap-2">
                      {setupManaged ? (
                        <Button variant="outline" size="sm" asChild>
                          <Link to="/setup" onClick={closeDetail}>{t('settings.reopenSetup')}</Link>
                        </Button>
                      ) : removeButton()}
                      <div className="flex flex-wrap items-center gap-2">
                        <Button variant="outline" size="sm" disabled={busy} onClick={() => void testExisting(selected)}>
                          <CheckCircle2 className="size-3.5" />
                          <span>{t('providers.testConnection')}</span>
                        </Button>
                        <Button
                          size="sm"
                          variant={createdId === selected.id ? 'outline' : 'default'}
                          onClick={() => openDetail(selected, 'edit')}
                        >
                          <Pencil className="size-3.5" />
                          <span>{t('common.edit')}</span>
                        </Button>
                        {createdId === selected.id && (
                          <Button size="sm" asChild>
                            <Link to="/domains" onClick={closeDetail}>{t('providers.addDomain')}</Link>
                          </Button>
                        )}
                      </div>
                    </div>
                  </DialogFooter>
                </>
              ) : (
                <form onSubmit={(event) => saveEdit(event, selected)} className="flex flex-col min-h-0 flex-1">
                  <DialogBody>
                    <div className="space-y-1.5">
                      <Label htmlFor="edit-provider-name">{t('providers.connectionName')}</Label>
                      <Input
                        id="edit-provider-name"
                        value={editName}
                        onChange={(event) => setEditName(event.target.value)}
                        disabled={busy}
                        required
                        maxLength={120}
                      />
                    </div>
                    <div className="flex items-center justify-between gap-3 rounded-xl border border-border/80 bg-muted/25 px-4 py-3">
                      <Label htmlFor="edit-provider-enabled">{t('providers.enabledLabel')}</Label>
                      <Switch
                        id="edit-provider-enabled"
                        checked={editEnabled}
                        onCheckedChange={setEditEnabled}
                        disabled={busy}
                      />
                    </div>
                    {setupManaged && (
                      <Alert variant="info">
                        <BookOpen className="size-4" />
                        <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                          <span>{t('providers.setupManagedNotice')}</span>
                          <Button variant="outline" size="sm" asChild>
                            <Link to="/setup" onClick={closeDetail}>{t('settings.reopenSetup')}</Link>
                          </Button>
                        </AlertDescription>
                      </Alert>
                    )}
                    <div className="space-y-3.5 rounded-xl border border-border/80 bg-muted/30 p-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-semibold">{t('providers.configureCredentials')}</span>
                        {guideButton(selected.driver, selectedWebhook)}
                      </div>
                      <ProviderFields
                        driver={selected.driver}
                        values={{ ...selected.fields, ...editFields }}
                        onChange={(key, value) => {
                          setEditFields((fields) => ({ ...fields, [key]: value }))
                          setEditTestStatus(null)
                        }}
                        idPrefix="edit-provider"
                        configuredSecretFields={selected.configuredSecretFields}
                        disabled={busy || setupManaged}
                        twoColumns
                      />
                      <TestResult status={editTestStatus} />
                    </div>
                  </DialogBody>
                  <DialogFooter className="border-t border-border/70 bg-muted/35 px-6 py-3.5">
                    <div className="flex flex-wrap items-center justify-between w-full gap-2">
                      <Button variant="outline" size="sm" disabled={busy} onClick={() => void testExisting(selected, true)}>
                        <Sparkles className="size-3.5 text-primary" />
                        <span>{t('providers.testConnection')}</span>
                      </Button>
                      <div className="flex flex-wrap items-center gap-2">
                        <Button variant="ghost" size="sm" onClick={() => setDetailTab('overview')} disabled={busy}>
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

      <Dialog open={removeOpen && Boolean(selected) && !setupManaged} onOpenChange={setRemoveOpen}>
        <DialogContent>
          {selected && (
            <>
              <DialogHeader>
                <DialogTitle>{t('providers.removeTitle', { name: selected.name })}</DialogTitle>
                <DialogDescription>{t('providers.removeDescription')}</DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button variant="ghost" onClick={() => setRemoveOpen(false)} disabled={busy}>{t('common.cancel')}</Button>
                <Button
                  variant="destructive"
                  disabled={busy || selectedNames.length > 0}
                  onClick={() => void removeProvider(selected)}
                >
                  {t('common.remove')}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>

      <ProviderChooserDialog open={chooserOpen} onOpenChange={setChooserOpen} onChoose={chooseDriver} />
      <Dialog open={Boolean(create)} onOpenChange={(open) => !open && setCreate(null)}>
        <DialogContent padded={false} className="max-w-2xl">
          {create && (
            <>
              <DialogHeader
                className="border-b border-border/70 px-6 py-4"
                icon={<ProviderBrandIcon driver={create.driver} />}
              >
                <DialogTitle>{t('providers.addProvider')}</DialogTitle>
                <DialogDescription>{t(`providers.drivers.${create.driver}`)}</DialogDescription>
              </DialogHeader>
              <form onSubmit={saveNew} className="flex flex-col min-h-0 flex-1">
                <DialogBody className="space-y-5">
                  <div className="space-y-3.5 rounded-xl border border-border/80 bg-muted/35 p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-semibold">{t('providers.configureCredentials')}</span>
                      {guideButton(create.driver)}
                    </div>
                    {create.driver !== 'resend' && (
                      <Alert variant="info">
                        <Wand2 className="size-4" />
                        <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                          <span>{t(`providerSetup.options.${create.driver}.description`)}</span>
                          <Button
                            size="sm"
                            disabled={busy}
                            onClick={() => {
                              setCreate(null)
                              if (create.driver === 'cloudflare') setCloudflareSetup({})
                              else setSesSetupOpen(true)
                            }}
                          >
                            {t('providers.automaticSetup')}
                          </Button>
                        </AlertDescription>
                      </Alert>
                    )}
                    <div className="space-y-1.5">
                      <Label htmlFor="new-provider-name">{t('providers.connectionName')}</Label>
                      <Input
                        id="new-provider-name"
                        value={create.name}
                        onChange={(event) => {
                          const name = event.target.value
                          setCreate((form) => form && { ...form, name })
                        }}
                        placeholder={t('providers.connectionNamePlaceholder')}
                        disabled={busy}
                        required
                        maxLength={120}
                      />
                    </div>
                    <ProviderFields
                      driver={create.driver}
                      values={create.fields}
                      onChange={(key, value) => {
                        setCreate((form) => form && { ...form, fields: { ...form.fields, [key]: value } })
                        setCreateTestStatus(null)
                      }}
                      idPrefix="new-provider"
                      disabled={busy}
                      twoColumns
                    />
                    <TestResult status={createTestStatus} />
                  </div>
                </DialogBody>
                <DialogFooter className="border-t border-border/70 bg-muted/35 px-6 py-3.5">
                  <div className="flex flex-wrap items-center justify-between w-full gap-2">
                    <Button variant="outline" size="sm" onClick={() => void testUnsaved()} disabled={busy}>
                      <Sparkles className="size-3.5 text-primary" />
                      <span>{t('providers.testConnection')}</span>
                    </Button>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button variant="ghost" size="sm" onClick={() => setCreate(null)} disabled={busy}>
                        {t('common.cancel')}
                      </Button>
                      <Button type="submit" size="sm" disabled={busy}>
                        {busy ? t('common.saving') : t('common.save')}
                      </Button>
                    </div>
                  </div>
                </DialogFooter>
              </form>
            </>
          )}
        </DialogContent>
      </Dialog>

      <CloudflareSetupDialog
        open={Boolean(cloudflareSetup)}
        onOpenChange={(open) => !open && setCloudflareSetup(null)}
        connectionId={cloudflareSetup?.connectionId}
        onFinished={() => void refreshProviders()}
      />
      <SesSetupDialog
        open={sesSetupOpen}
        onOpenChange={setSesSetupOpen}
        onFinished={() => void refreshProviders()}
      />

      <Sheet open={Boolean(guide)} onOpenChange={(open) => !open && setGuide(null)}>
        <SheetContent side="right" className="w-full sm:w-[520px] max-w-full sm:max-w-[92vw] p-0 bg-card overflow-hidden">
          <SheetTitle className="sr-only">{t('setup.guide.title')}</SheetTitle>
          {guide && (
            <ProviderGuidePanel
              guideKey={guide.driver}
              variant="drawer"
              copyableValues={guide.webhookUrl ? [{ label: t('providers.webhookEndpoint'), value: guide.webhookUrl }] : undefined}
            />
          )}
        </SheetContent>
      </Sheet>
    </div>
  )
}
