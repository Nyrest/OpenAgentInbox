import { PagePending } from '@/components/page-pending'
import { providersOptions } from '@/lib/queries/mail'
import { canManage, managerWorkspace } from '@/lib/queries/session'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute, Link } from '@tanstack/react-router'
import { BookOpen, CheckCircle2, ChevronRight, ExternalLink, Pencil, Plug, Plus, Sparkles, Trash2, Wand2, Webhook } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { ProviderBrandIcon, StatusPulse } from '@/components/brand-icons'
import { CopyButton } from '@/components/copy-button'
import { ConnectAccountCard } from '@/components/mail-onboarding'
import { EmptyState, PageHeader } from '@/components/page-header'
import { ProviderCapabilityBadges } from '@/components/provider-capability-badges'
import { ProviderCreateForm, providerTestLabels, ProviderTestResult, TEST_STATUS } from '@/components/provider-create-form'
import { ProviderFields } from '@/components/provider-fields'
import { ProviderGuidePanel } from '@/components/provider-guide-panel'
import { AccountSetupDialog, ProviderChooserDialog, ProviderChooserGrid } from '@/components/provider-setup'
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
import { MAIL_PROVIDER_FIELD_GROUPS } from '@openagentinbox/shared'
import { fieldLabel, VERIFIED_VENDOR_LINKS, type MailProviderDriver } from '@/lib/vendor-guides'
import { useWorkspace } from '@/lib/workspace'
import { deleteProviderConnection, listProviderConnections, testProviderConnection, updateProviderConnection } from '@/server/providers.functions'

export const Route = createFileRoute('/_app/providers')({
  loader: async ({ context: { queryClient } }) => {
    const org = await managerWorkspace(queryClient)
    await queryClient.ensureQueryData(providersOptions(org.id))
  },
  pendingComponent: PagePending,
  component: ProvidersPage,
})

type ProviderRow = Awaited<ReturnType<typeof listProviderConnections>>[number]
type TestResult = Awaited<ReturnType<typeof testProviderConnection>>

function domainNames(provider: ProviderRow) {
  return [...new Map(provider.domains.map(({ id, name }) => [id, name])).values()]
}

function ProviderStatus({ provider }: { provider: ProviderRow }) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <StatusPulse
        tone={provider.health === 'healthy' ? 'healthy' : provider.health === 'unhealthy' ? 'error' : 'neutral'}
        label={t(`common.${provider.health}`)}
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

const providerRoles = { receive: true, send: true }

function GuidedProviderCreate({ organizationId, driver, onManual, onConnected, onClose }: {
  organizationId: string
  driver: MailProviderDriver
  onManual: () => void
  onConnected: () => void
  onClose: () => void
}) {
  const { t } = useTranslation()
  const [connected, setConnected] = useState(false)

  return (
    <>
      <DialogBody>
        <ConnectAccountCard
          organizationId={organizationId}
          driver={driver}
          roles={providerRoles}
          onConnected={(connection) => {
            setConnected(Boolean(connection))
            if (connection) onConnected()
          }}
        />
        {!connected && (
          <Button size="sm" variant="link" className="h-auto px-0" onClick={onManual}>
            {t('providers.enterSettingsManually')}
          </Button>
        )}
      </DialogBody>
      {connected && (
        <DialogFooter className="border-t border-border/70 bg-muted/35 px-6 py-3.5">
          <Button size="sm" onClick={onClose}>{t('providerSetup.done')}</Button>
        </DialogFooter>
      )}
    </>
  )
}

function ProvidersPage() {
  const { t, i18n } = useTranslation()
  const { notify } = useToast()
  const { organizationId, activeOrganization } = useWorkspace()
  const queryClient = useQueryClient()
  const queryKey = providersOptions(organizationId).queryKey
  const refreshProviders = () => queryClient.invalidateQueries({ queryKey })

  const [chooserOpen, setChooserOpen] = useState(false)
  const [create, setCreate] = useState<MailProviderDriver | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [createdId, setCreatedId] = useState<string | null>(null)
  const [detailTab, setDetailTab] = useState<'overview' | 'edit'>('overview')
  const [editName, setEditName] = useState('')
  const [editEnabled, setEditEnabled] = useState(true)
  const [editFields, setEditFields] = useState<Record<string, string>>({})
  const [editTestResult, setEditTestResult] = useState<TestResult | null>(null)
  const [removeOpen, setRemoveOpen] = useState(false)
  const [pending, setPending] = useState<{ id: string; action: 'test' | 'save' | 'remove'; enabled?: boolean } | null>(null)
  const busy = Boolean(pending)
  const [guide, setGuide] = useState<{ driver: MailProviderDriver; webhookUrl?: string } | null>(null)
  const [manualCreate, setManualCreate] = useState(false)
  const [setup, setSetup] = useState<{ id: string; driver: 'cloudflare' | 'ses'; region?: string } | null>(null)

  const providersQuery = useQuery({ ...providersOptions(organizationId), enabled: canManage(activeOrganization) })
  const providers = providersQuery.data ?? []
  const selected = providers.find((provider) => provider.id === selectedId)
  const shownEnabled = selected && pending?.id === selected.id ? pending.enabled ?? selected.enabled : selected?.enabled
  const selectedNames = selected ? domainNames(selected) : []
  const selectedWebhook = selected?.webhookUrl
  const publicFields = selected ? MAIL_PROVIDER_FIELD_GROUPS[selected.driver]
    .flatMap((group) => group.fields)
    .filter((field) => !field.secret && selected.fields[field.key]) : []

  function chooseDriver(driver: MailProviderDriver) {
    setChooserOpen(false)
    setManualCreate(false)
    setCreate(driver)
  }

  function closeCreate() {
    setCreate(null)
  }

  function startSetup(provider: Pick<ProviderRow, 'id' | 'driver' | 'fields'>) {
    if (provider.driver !== 'resend') setSetup({ id: provider.id, driver: provider.driver, region: provider.fields.region })
  }

  function openDetail(provider: Pick<ProviderRow, 'id' | 'name' | 'enabled'>, tab: 'overview' | 'edit' = 'overview') {
    setSelectedId(provider.id)
    setCreatedId(null)
    setDetailTab(tab)
    setRemoveOpen(false)
    setEditName(provider.name)
    setEditEnabled(provider.enabled)
    setEditFields({})
    setEditTestResult(null)
  }

  function closeDetail() {
    setSelectedId(null)
    setCreatedId(null)
    setRemoveOpen(false)
  }

  function changedFields(provider: ProviderRow) {
    return Object.fromEntries(Object.entries(editFields)
      .map(([key, value]) => [key, value.trim()] as const)
      .filter(([key, value]) => value !== (provider.fields[key] ?? '')))
  }

  async function testExisting(provider: ProviderRow, editing = false) {
    if (!organizationId) return
    const fields = editing ? changedFields(provider) : {}
    const testingChanges = Object.keys(fields).length > 0
    setPending({ id: provider.id, action: 'test' })
    if (editing) setEditTestResult(null)
    try {
      const result = await testProviderConnection({
        data: { organizationId, connectionId: provider.id, configuration: testingChanges ? { fields } : {} },
      })
      if (!testingChanges) await refreshProviders()
      if (editing) setEditTestResult(result)
      else {
        for (const label of providerTestLabels(result)) notify(t(label), TEST_STATUS[result.status].toast)
      }
    } catch {
      if (editing) setEditTestResult({ status: 'failed', failed: [] })
      else notify(t('providers.testFailed'), 'error')
    } finally {
      setPending(null)
    }
  }

  async function updateProvider(provider: ProviderRow, changes: { name?: string; enabled?: boolean; fields?: Record<string, string> }) {
    if (!organizationId) return
    setPending({ id: provider.id, action: 'save', enabled: changes.enabled })
    try {
      await updateProviderConnection({ data: { organizationId, connectionId: provider.id, changes } })
      await refreshProviders()
      setEditFields({})
      setEditTestResult(null)
      setEditEnabled(changes.enabled ?? provider.enabled)
      setDetailTab('overview')
      notify(t('common.savedSuccessfully'), 'success')
    } catch (error) {
      notify(error instanceof Error ? error.message : t('common.unexpectedError'), 'error')
    } finally {
      setPending(null)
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
      ...(Object.keys(fields).length > 0 && { fields }),
    }
    if (Object.keys(changes).length) void updateProvider(provider, changes)
    else setDetailTab('overview')
  }

  async function removeProvider(provider: ProviderRow) {
    if (!organizationId || provider.domains.length || busy) return
    setPending({ id: provider.id, action: 'remove' })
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
      setPending(null)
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

  if (!canManage(activeOrganization)) return null
  return (
    <div className="workspace-page" data-route="providers">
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
                        loading={pending?.action === 'test' && pending.id === provider.id}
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

      <Dialog open={Boolean(selected) && !setup} onOpenChange={(open) => !open && closeDetail()}>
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
                      disabled={busy}
                      onClick={() => setDetailTab(tab)}
                      className={cn(
                        'inline-flex items-center gap-1.5 rounded-lg px-3 py-1 text-xs font-medium transition-colors cursor-pointer',
                        detailTab === tab
                          ? 'bg-card text-foreground ring-1 ring-border/75'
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
                        checked={shownEnabled} aria-busy={pending?.enabled !== undefined}
                        disabled={busy}
                        onCheckedChange={(enabled) => void updateProvider(selected, { enabled })}
                      />
                      <div className="space-y-0.5">
                        <Label htmlFor="detail-provider-enabled">{t('providers.enabledLabel')}</Label>
                        <p className="text-xs text-muted-foreground">
                          {shownEnabled ? t('common.enabled') : t('common.disabled')}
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
                        {selected.driver !== 'resend' && (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={busy}
                            onClick={() => startSetup(selected)}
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
                            <span className="text-muted-foreground">{t(fieldLabel(field.key))}</span>
                            <span className="font-mono font-medium text-foreground truncate">{selected.fields[field.key]}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </DialogBody>

                  <DialogFooter className="border-t border-border/70 bg-muted/35 px-6 py-3.5">
                    <div className="flex flex-wrap items-center justify-between w-full gap-2">
                      {removeButton()}
                      <div className="flex flex-wrap items-center gap-2">
                        <Button variant="outline" size="sm" loading={pending?.action === 'test'} disabled={busy} onClick={() => void testExisting(selected)}>
                          <CheckCircle2 className="size-3.5" />
                          <span>{t('providers.testConnection')}</span>
                        </Button>
                        <Button
                          size="sm"
                          variant={createdId === selected.id ? 'outline' : 'default'}
                          onClick={() => setDetailTab('edit')}
                        >
                          <Pencil className="size-3.5" />
                          <span>{t('common.edit')}</span>
                        </Button>
                        {createdId === selected.id && (
                          <Button size="sm" asChild>
                            <Link to="/domains" search={{ add: true }} onClick={closeDetail}>{t('providers.addDomain')}</Link>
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
                          setEditTestResult(null)
                        }}
                        idPrefix="edit-provider"
                        configuredSecretFields={selected.configuredSecretFields}
                        disabled={busy}
                        twoColumns
                      />
                      <ProviderTestResult result={editTestResult} />
                    </div>
                  </DialogBody>
                  <DialogFooter className="border-t border-border/70 bg-muted/35 px-6 py-3.5">
                    <div className="flex flex-wrap items-center justify-between w-full gap-2">
                      <Button variant="outline" size="sm" loading={pending?.action === 'test'} disabled={busy} onClick={() => void testExisting(selected, true)}>
                        <Sparkles className="size-3.5 text-primary" />
                        <span>{t('providers.testConnection')}</span>
                      </Button>
                      <div className="flex flex-wrap items-center gap-2">
                        <Button variant="ghost" size="sm" onClick={() => openDetail(selected)} disabled={busy}>
                          {t('common.cancel')}
                        </Button>
                        <Button type="submit" size="sm" loading={pending?.action === 'save'} disabled={busy}>
                          {t('common.save')}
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

      <Dialog open={removeOpen && Boolean(selected)} onOpenChange={setRemoveOpen}>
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
                  loading={pending?.action === 'remove'} disabled={busy || selectedNames.length > 0}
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
      <Dialog open={Boolean(create)} onOpenChange={(open) => !open && closeCreate()}>
        <DialogContent padded={false} className="max-w-2xl">
          {create && organizationId && (
            <>
              <DialogHeader
                className="border-b border-border/70 px-6 py-4"
                icon={<ProviderBrandIcon driver={create} />}
              >
                <DialogTitle>{t('providers.addProvider')}</DialogTitle>
                <DialogDescription>{t(`providers.drivers.${create}`)}</DialogDescription>
              </DialogHeader>
              {manualCreate ? (
                <ProviderCreateForm
                  key={create}
                  organizationId={organizationId}
                  driver={create}
                  onCancel={closeCreate}
                  onCreated={async (provider) => {
                    setCreate(null)
                    openDetail(provider)
                    setCreatedId(provider.id)
                    await refreshProviders()
                  }}
                  guide={guideButton(create)}
                />
              ) : (
                <GuidedProviderCreate
                  key={create}
                  organizationId={organizationId}
                  driver={create}
                  onManual={() => setManualCreate(true)}
                  onConnected={() => void refreshProviders()}
                  onClose={closeCreate}
                />
              )}
            </>
          )}
        </DialogContent>
      </Dialog>

      {setup && (
        <AccountSetupDialog
          key={setup.id}
          provider={setup}
          onClose={() => setSetup(null)}
          onFinished={() => { setCreatedId(setup.id); void refreshProviders() }}
        />
      )}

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
