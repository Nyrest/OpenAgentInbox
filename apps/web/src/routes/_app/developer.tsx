import { formatDate, formatNumber, formatTime } from '@openagentinbox/i18n'
import { MAIL_AGENT_SCOPES, MAX_KEY_RESTRICTION_IDS, scopeSchema, type Scope } from '@openagentinbox/shared'
import { useQuery, useQueryClient, useSuspenseQueries, useSuspenseQuery } from '@tanstack/react-query'
import { createFileRoute, useHydrated, useNavigate } from '@tanstack/react-router'
import {
  Activity,
  BookOpen,
  Cpu,
  ExternalLink,
  FileJson,
  Inbox,
  KeyRound,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Terminal,
  Webhook,
} from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { z } from 'zod'
import { LetterAvatar, StatusPulse, TintedIcon } from '@/components/brand-icons'
import { CopyButton } from '@/components/copy-button'
import { McpSubscriptions } from '@/components/mcp-subscriptions'
import { EmptyState, PageHeader } from '@/components/page-header'
import { PagePending } from '@/components/page-pending'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { ActionButton } from '@/components/action-button'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { PanelPending, Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useToast } from '@/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { usePreferences } from '@/lib/preferences'
import {
  apiKeysOptions, clientsOptions, grantsOptions, mcpSubscriptionsOptions, recentEventsOptions, subscriptionsOptions,
} from '@/lib/queries/developer'
import { domainsOptions, inboxesOptions } from '@/lib/queries/mail'
import { canManage } from '@/lib/queries/session'
import { cn } from '@/lib/utils'
import { useWorkspace } from '@/lib/workspace'
import { createScopedApiKey, revokeApiKey } from '@/server/api-keys.functions'
import {
  createEventSubscription,
  listWebhookDeliveries,
  renewEventSubscription,
  revokeEventSubscription,
} from '@/server/events.functions'
import { registerOAuthClient, revokeOAuthGrant } from '@/server/oauth.functions'

const developerTab = z.enum(['apiKeys', 'mcp', 'oauth', 'webhooks'])

function visibleTab(tab: z.infer<typeof developerTab> | undefined, manager: boolean) {
  return tab && tab !== 'apiKeys' ? tab : manager ? 'apiKeys' : 'oauth'
}

export const Route = createFileRoute('/_app/developer')({
  validateSearch: z.object({ tab: developerTab.optional() }),
  pendingComponent: PagePending,
  component: DeveloperPage,
})

const CORE_EVENT_TYPES = [
  'message.received',
  'message.sent',
  'message.delivered',
  'message.bounced',
  'message.complained',
  'draft.scheduled',
] as const

const SCOPE_PRESETS: Record<'readOnly' | 'mailAgent' | 'events' | 'full', Scope[]> = {
  readOnly: ['inboxes:read', 'messages:read', 'attachments:read', 'metrics:read', 'events:read'],
  mailAgent: [...MAIL_AGENT_SCOPES],
  events: ['inboxes:read', 'messages:read', 'events:read', 'events:manage'],
  full: [...scopeSchema.options],
}

const EXPIRY_QUICK_DAYS = ['7', '30', '90', '365'] as const

function sameScopes(a: Scope[], b: Scope[]) {
  if (a.length !== b.length) return false
  const set = new Set(a)
  return b.every((s) => set.has(s))
}

function OAuthRegistration() {
  const { t } = useTranslation()
  const { notify } = useToast()
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [resource, setResource] = useState<'/mcp' | '/api/v1'>('/mcp')
  const [scopes, setScopes] = useState<Scope[]>(SCOPE_PRESETS.readOnly)
  const [busy, setBusy] = useState(false)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    setBusy(true)
    try {
      await registerOAuthClient({
        data: { name: String(form.get('client_name')), redirectUri: String(form.get('redirect_uri')), resource, scopes },
      })
      void queryClient.invalidateQueries({ queryKey: ['oauth-clients'] })
      setOpen(false)
      notify(t('common.savedSuccessfully'), 'success')
    } catch (error) {
      notify(error instanceof Error ? error.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm">
          <Plus className="size-3.5" />
          {t('common.create')}
        </Button>
      </DialogTrigger>
      <DialogContent aria-describedby={undefined}>
        <DialogHeader><DialogTitle>{t('developer.oauthClients')}</DialogTitle></DialogHeader>
        <form onSubmit={submit} className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="oauth-client-name">client_name</Label>
            <Input id="oauth-client-name" name="client_name" required maxLength={100} />
          </div>
          <div className="space-y-2">
            <Label htmlFor="oauth-redirect-uri">redirect_uri</Label>
            <Input id="oauth-redirect-uri" name="redirect_uri" type="url" required maxLength={2048} />
          </div>
          <fieldset className="text-sm">
            <legend className="mb-2 text-xs font-medium">resource</legend>
            <RadioGroup name="resource" value={resource} onValueChange={(value) => setResource(value as typeof resource)}
              className="flex flex-wrap gap-3">
              <label className="flex cursor-pointer items-center gap-2">
                <RadioGroupItem value="/mcp" />
                {t('developer.tabs.mcp')}
              </label>
              <label className="flex cursor-pointer items-center gap-2">
                <RadioGroupItem value="/api/v1" />
                {t('developer.restDocsTitle')}
              </label>
            </RadioGroup>
          </fieldset>
          <fieldset>
            <legend className="mb-2 text-xs font-medium">{t('developer.keyScopes')}</legend>
            <div className="grid gap-2 rounded-lg border p-3 sm:grid-cols-2">
              {scopeSchema.options.map((scope) => (
                <label key={scope} className="flex items-center gap-2 font-mono text-xs">
                  <Checkbox
                    checked={scopes.includes(scope)}
                    onCheckedChange={(checked) => setScopes((current) =>
                      checked ? [...current, scope] : current.filter((value) => value !== scope),
                    )}
                  />
                  {scope}
                </label>
              ))}
            </div>
          </fieldset>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>{t('common.cancel')}</Button>
            <Button type="submit" loading={busy} disabled={scopes.length === 0}>
              {t('common.create')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function KeyAccessSelector({ kind, options, ids, onChange, status }: {
  kind: 'domains' | 'inboxes'
  options: { id: string; label: string; verified?: boolean }[]
  ids: string[] | null
  onChange: (ids: string[] | null) => void
  status: 'pending' | 'error' | 'success'
}) {
  const { t } = useTranslation()
  const domains = kind === 'domains'
  return (
    <fieldset className="space-y-2">
      <legend className="text-xs font-medium">{t(domains ? 'nav.domains' : 'nav.inboxes')}</legend>
      <RadioGroup name={kind} value={ids === null ? 'all' : 'selected'}
        onValueChange={(value) => onChange(value === 'all' ? null : [])}
        className="flex flex-wrap items-start gap-x-4 gap-y-2 text-sm">
        <label className="flex cursor-pointer items-start gap-2">
          <RadioGroupItem value="all" className="mt-0.5" />
          <span>
            {t(domains ? 'developer.keyAllDomains' : 'developer.keyAllDomainInboxes')}
            {domains && <span className="block text-xs text-muted-foreground">{t('developer.keyAllDomainsHint')}</span>}
          </span>
        </label>
        <label className="flex cursor-pointer items-center gap-2">
          <RadioGroupItem value="selected" />
          {t(domains ? 'developer.keySelectedDomains' : 'developer.keySelectedInboxes')}
        </label>
      </RadioGroup>
      {ids !== null && (
        <div className="flex max-h-40 flex-wrap gap-2 overflow-y-auto">
          {options.length === 0 && (
            <p className="text-xs text-muted-foreground" role="status">
              {status === 'pending' ? t('common.loading') : status === 'error' ? t('common.unexpectedError')
                : t(domains ? 'domains.emptyTitle' : 'inboxes.emptyTitle')}
            </p>
          )}
          {options.map(({ id, label, verified }) => {
            const selected = ids.includes(id)
            return (
              <label
                key={id}
                className={cn(
                  'inline-flex max-w-full items-center gap-2 rounded-md border px-3 py-1.5 text-xs cursor-pointer transition-colors',
                  selected ? 'border-primary/40 bg-accent text-accent-foreground' : 'bg-card hover:bg-muted',
                )}
              >
                <Checkbox
                  checked={selected}
                  disabled={!selected && ids.length >= MAX_KEY_RESTRICTION_IDS}
                  onCheckedChange={(checked) => onChange(checked ? [...ids, id] : ids.filter((value) => value !== id))}
                />
                {!domains && <Inbox className="size-3 shrink-0 text-muted-foreground" />}
                <span className="break-all font-mono text-2xs">{label}</span>
                {domains && <Badge variant="outline">{t(verified ? 'common.verified' : 'developer.keyUnverified')}</Badge>}
              </label>
            )
          })}
        </div>
      )}
    </fieldset>
  )
}

function KeyAccessSummary({ domains, inboxes }: { domains?: string[]; inboxes?: string[] }) {
  const { t } = useTranslation()
  const summary = t('developer.keyAccessSummary', {
    domains: domains ? t('developer.keyDomainCount', { count: domains.length }) : t('developer.keyAllDomains'),
    inboxes: inboxes ? t('developer.keyInboxCount', { count: inboxes.length }) : t('metrics.allInboxes'),
  })
  return (
    <div className="mt-1 text-xs text-muted-foreground">
      {!domains && !inboxes ? summary : (
        <Tooltip>
          <TooltipTrigger asChild>
            <span tabIndex={0} className="cursor-help">{summary}</span>
          </TooltipTrigger>
          <TooltipContent className="max-h-56 overflow-y-auto break-all">
            {domains?.map((name) => <div key={name}>{name}</div>)}
            {inboxes?.map((email) => <div key={email}>{email}</div>)}
          </TooltipContent>
        </Tooltip>
      )}
    </div>
  )
}

function DeveloperPage() {
  const { t } = useTranslation()
  const { notify } = useToast()
  const { locale, timezone } = usePreferences()
  const { organizationId, activeOrganization } = useWorkspace()
  const manager = canManage(activeOrganization)
  const managedId = manager ? organizationId : null
  const navigate = useNavigate()
  const tab = visibleTab(Route.useSearch().tab, manager)
  const hydrated = useHydrated()
  const queryClient = useQueryClient()

  // API Key creation state
  const [keyOpen, setKeyOpen] = useState(false)
  const [keyName, setKeyName] = useState('')
  const [keyScopes, setKeyScopes] = useState<Scope[]>(SCOPE_PRESETS.mailAgent)
  // null grants all, while an empty selection must never be submitted as unrestricted.
  const [keyDomainIds, setKeyDomainIds] = useState<string[] | null>(null)
  const [keyInboxIds, setKeyInboxIds] = useState<string[] | null>(null)
  const [keyExpiryDays, setKeyExpiryDays] = useState('90')
  const [issuedSecret, setIssuedSecret] = useState<string | null>(null)

  // Webhook subscription state
  const [subOpen, setSubOpen] = useState(false)
  const [targetUrl, setTargetUrl] = useState('')
  const [subEvents, setSubEvents] = useState<string[]>(['message.received'])
  const [subDays, setSubDays] = useState('30')
  const [issuedWebhookSecret, setIssuedWebhookSecret] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const inboxesQuery = useQuery({ ...inboxesOptions(managedId), enabled: Boolean(managedId && keyOpen) })
  const keysQuery = useQuery({ ...apiKeysOptions(managedId), enabled: false })
  const domainsQuery = useQuery({
    ...domainsOptions(managedId),
    enabled: Boolean(managedId && keyOpen),
  })
  const keyDomains = domainsQuery.data ?? []
  const allInboxes = inboxesQuery.data ?? []
  const keyInboxes = allInboxes.filter((inbox) => !keyDomainIds || keyDomainIds.includes(inbox.domainId))
  const invalidAccess = keyDomainIds?.length === 0 || keyInboxIds?.length === 0

  function changeKeyDomains(ids: string[] | null) {
    setKeyDomainIds(ids)
    if (ids && keyInboxIds) {
      setKeyInboxIds(allInboxes.filter((inbox) => ids.includes(inbox.domainId) && keyInboxIds.includes(inbox.id))
        .map((inbox) => inbox.id))
    }
  }

  const subsQuery = useQuery({ ...subscriptionsOptions(managedId), enabled: false })
  const eventsQuery = useQuery({
    ...recentEventsOptions(organizationId), enabled: Boolean(organizationId && tab === 'webhooks'),
  })

  function prefetchEvents() {
    if (organizationId) void queryClient.prefetchQuery(recentEventsOptions(organizationId))
    if (managedId) {
      void queryClient.prefetchQuery(subscriptionsOptions(managedId))
      void queryClient.prefetchInfiniteQuery(mcpSubscriptionsOptions(managedId))
    }
  }

  const origin = hydrated ? window.location.origin : 'https://your-domain.example'
  const mcpUrl = `${origin}/mcp`
  const mcpSnippet = JSON.stringify(
    {
      mcpServers: {
        openagentinbox: {
          type: 'http',
          url: mcpUrl,
          headers: { Authorization: 'Bearer <YOUR_API_KEY>' },
        },
      },
    },
    null,
    2,
  )

  async function handleCreateKey(event: FormEvent) {
    event.preventDefault()
    if (!manager || !organizationId || keyScopes.length === 0 || invalidAccess) return
    setBusy(true)
    try {
      const days = Math.max(1, Math.min(365, Number(keyExpiryDays) || 90))
      const created = await createScopedApiKey({
        data: {
          organizationId,
          name: keyName.trim(),
          scopes: keyScopes,
          ...(keyDomainIds && { domainIds: keyDomainIds }),
          ...(keyInboxIds && { inboxIds: keyInboxIds }),
          expiresIn: days * 86400,
        },
      })
      setIssuedSecret(created.key)
      setKeyOpen(false)
      setKeyName('')
      setKeyDomainIds(null)
      setKeyInboxIds(null)
      void queryClient.invalidateQueries({ queryKey: ['api-keys', organizationId] })
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  async function handleCreateSub(event: FormEvent) {
    event.preventDefault()
    if (!manager || !organizationId || subEvents.length === 0) return
    setBusy(true)
    try {
      const days = Math.max(1, Math.min(365, Number(subDays) || 30))
      const expiresAt = new Date(Date.now() + days * 86400_000).toISOString()
      const created = await createEventSubscription({
        data: {
          organizationId,
          targetUrl: targetUrl.trim(),
          eventTypes: subEvents,
          expiresAt,
        },
      })
      setIssuedWebhookSecret(created.signingSecret)
      setSubOpen(false)
      setTargetUrl('')
      void queryClient.invalidateQueries({ queryKey: ['event-subs', organizationId] })
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  const activeKeyCount = (keysQuery.data ?? []).filter((k) => k.enabled).length
  const activeSubCount = (subsQuery.data?.items ?? []).filter((s) => !s.revokedAt).length

  return (
    <div className="workspace-page" data-route="developer">
      <PageHeader
        icon={KeyRound}
        title={t('developer.title')}
        description={t('developer.subtitle')}
        actions={
          <>
            <Button variant="default" size="sm" asChild>
              <a href="/api/docs" target="_blank" rel="noreferrer">
                <BookOpen className="size-3.5" />
                <span>{t('developer.openScalarDocs')}</span>
                <ExternalLink className="size-3" />
              </a>
            </Button>
            <Button variant="outline" size="sm" asChild>
              <a href="/api/openapi.json" target="_blank" rel="noreferrer">
                <FileJson className="size-3.5" />
                <span>{t('developer.downloadOpenApi')}</span>
              </a>
            </Button>
          </>
        }
      />

      {manager && issuedSecret && (
        <Alert variant="warning">
          <ShieldAlert className="size-4" />
          <AlertTitle>{t('developer.keyCreatedNotice')}</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2.5 mt-2.5">
            <code className="code-surface font-mono text-xs break-all select-all px-3 py-2 rounded-lg border flex-1 min-w-48">
              {issuedSecret}
            </code>
            <div className="flex items-center gap-1.5 shrink-0">
              <CopyButton value={issuedSecret} />
              <Button variant="outline" size="sm" onClick={() => setIssuedSecret(null)}>
                {t('common.close')}
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}

      {manager && issuedWebhookSecret && (
        <Alert variant="warning">
          <ShieldAlert className="size-4" />
          <AlertTitle>{t('developer.signingSecretNotice')}</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2.5 mt-2.5">
            <code className="code-surface font-mono text-xs break-all select-all px-3 py-2 rounded-lg border flex-1 min-w-48">
              {issuedWebhookSecret}
            </code>
            <div className="flex items-center gap-1.5 shrink-0">
              <CopyButton value={issuedWebhookSecret} />
              <Button variant="outline" size="sm" onClick={() => setIssuedWebhookSecret(null)}>
                {t('common.close')}
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}

      <Tabs value={tab} onValueChange={next => void navigate({
        to: '/developer', resetScroll: false, search: next === 'apiKeys' ? {} : { tab: developerTab.parse(next) }, replace: true,
      })}>
        <TabsList>
          {manager && <TabsTrigger value="apiKeys" prefetch={() => {
            if (!managedId) return
            void queryClient.prefetchQuery(apiKeysOptions(managedId))
            void queryClient.prefetchQuery(inboxesOptions(managedId))
          }} className="gap-1.5">
            <KeyRound className="size-3.5" />
            <span>{t('developer.tabs.apiKeys')}</span>
            <Badge variant="secondary" className={cn('min-w-6 justify-center px-1.5 py-0 tabular-nums', (!hydrated || !activeKeyCount) && 'invisible')}>
              {hydrated && activeKeyCount}
            </Badge>
          </TabsTrigger>}
          <TabsTrigger value="mcp" className="gap-1.5">
            <Cpu className="size-3.5" />
            <span>{t('developer.tabs.mcp')}</span>
          </TabsTrigger>
          <TabsTrigger value="oauth" prefetch={() => {
            void queryClient.prefetchQuery(grantsOptions)
            void queryClient.prefetchQuery(clientsOptions)
          }} className="gap-1.5">
            <ShieldCheck className="size-3.5" />
            <span>{t('developer.tabs.oauth')}</span>
          </TabsTrigger>
          <TabsTrigger value="webhooks" prefetch={prefetchEvents} className="gap-1.5">
            <Webhook className="size-3.5" />
            <span>{t('developer.tabs.webhooks')}</span>
            {manager && (
              <Badge variant="secondary" className={cn('min-w-6 justify-center px-1.5 py-0 tabular-nums', (!hydrated || !activeSubCount) && 'invisible')}>
                {hydrated && activeSubCount}
              </Badge>
            )}
          </TabsTrigger>
        </TabsList>

        {/* API Keys */}
        {manager && <TabsContent value="apiKeys">
          {managedId && <ApiKeys organizationId={managedId} onCreate={() => setKeyOpen(true)} />}
        </TabsContent>}

        {/* MCP Server */}
        <TabsContent value="mcp">
          <Card className="overflow-hidden">
            <CardHeader className="border-b pb-4">
              <div className="flex items-start gap-3">
                <TintedIcon icon={Cpu} tone="neutral" />
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <CardTitle>{t('developer.mcpTitle')}</CardTitle>
                    <Badge variant="secondary" className="font-mono">
                      Streamable HTTP
                    </Badge>
                  </div>
                  <CardDescription>{t('developer.mcpSubtitle')}</CardDescription>
                </div>
              </div>
            </CardHeader>
            <CardContent className="pt-5 space-y-5">
              {/* Endpoint Pill */}
              <div className="code-surface rounded-lg border p-3.5 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <Terminal className="size-4 text-code-muted shrink-0" />
                  <div className="min-w-0">
                    <p className="eyebrow text-code-muted">{t('developer.mcpEndpointLabel')}</p>
                    <code className="font-mono text-sm text-code-accent break-all">{mcpUrl}</code>
                  </div>
                </div>
                <CopyButton value={mcpUrl} onCode />
              </div>

              {/* Config JSON Block */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <Label className="text-xs">{t('developer.mcpConfigSnippet')}</Label>
                  <CopyButton value={mcpSnippet} />
                </div>
                <div className="code-surface rounded-lg border overflow-hidden">
                  <div className="flex items-center px-3.5 py-2 border-b border-code-border">
                    <span className="font-mono text-2xs text-code-muted">mcp.json</span>
                  </div>
                  <pre className="p-4 font-mono text-xs leading-relaxed overflow-x-auto">{mcpSnippet}</pre>
                </div>
              </div>

              {/* Tools Overview */}
              <div className="rounded-lg border bg-muted/50 p-4 flex items-start gap-3">
                <TintedIcon icon={Sparkles} tone="primary" size="sm" />
                <div className="space-y-1">
                  <p className="text-xs font-medium text-foreground">{t('developer.mcpToolsOverview')}</p>
                  <p className="text-xs text-muted-foreground leading-relaxed">{t('developer.mcpToolsList')}</p>
                </div>
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        {/* OAuth 2.1 */}
        <TabsContent value="oauth" className="space-y-5">
          <OAuthPanel />
        </TabsContent>

        {/* Events & Webhooks */}
        <TabsContent value="webhooks" className="space-y-5">
          {managedId && <WebhookSubscriptions organizationId={managedId} onCreate={() => setSubOpen(true)} />}

          {managedId && <McpSubscriptions organizationId={managedId} />}

          <Card>
            <CardHeader className="pb-3">
              <div className="flex items-center gap-2.5">
                <TintedIcon icon={Activity} tone="neutral" size="sm" />
                <CardTitle>{t('developer.recentEvents')}</CardTitle>
              </div>
            </CardHeader>
            <CardContent>
              {eventsQuery.isLoading ? <PanelPending /> : eventsQuery.isLoadingError ? (
                <p role="alert">{t('common.unexpectedError')}</p>
              ) : (eventsQuery.data?.items.length ?? 0) === 0 ? (
                <p className="text-xs text-muted-foreground py-4 text-center">{t('developer.noEvents')}</p>
              ) : (
                <div className="divide-y rounded-lg border overflow-hidden">
                  {eventsQuery.data!.items.map((ev) => (
                    <div key={ev.id} className="flex items-center justify-between gap-2 px-3.5 py-2.5 text-xs hover:bg-muted transition-colors">
                      <div className="flex items-center gap-2.5">
                        <span aria-hidden="true" className="size-1.5 rounded-full bg-primary shrink-0" />
                        <Badge variant="outline" className="font-mono">
                          {ev.eventType}
                        </Badge>
                      </div>
                      <span className="text-muted-foreground tabular-nums">
                        {formatDate(new Date(ev.occurredAt), locale, timezone, { month: 'short', day: 'numeric' })}{' '}
                        {formatTime(new Date(ev.occurredAt), locale, timezone)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      {/* Redesigned Create API Key Modal */}
      <Dialog open={manager && keyOpen} onOpenChange={setKeyOpen}>
        <DialogContent padded={false} className="max-w-2xl">
          <div className="border-b px-6 py-4">
            <DialogHeader icon={<TintedIcon icon={KeyRound} tone="primary" />}>
              <DialogTitle>{t('developer.createKey')}</DialogTitle>
              <DialogDescription>{t('developer.apiKeysSubtitle')}</DialogDescription>
            </DialogHeader>
          </div>

          <form onSubmit={handleCreateKey} className="flex flex-col flex-1 min-h-0 overflow-hidden">
            <DialogBody className="space-y-5">
              <div className="grid gap-4 sm:grid-cols-3">
                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor="key-name">{t('developer.keyName')}</Label>
                  <Input
                    id="key-name"
                    value={keyName}
                    onChange={(e) => setKeyName(e.target.value)}
                    placeholder={t('developer.keyNamePlaceholder')}
                    required
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="key-days">{t('developer.keyExpiryDays')}</Label>
                  <Input
                    id="key-days"
                    type="number"
                    min={1}
                    max={365}
                    value={keyExpiryDays}
                    onChange={(e) => setKeyExpiryDays(e.target.value)}
                  />
                  <div className="flex items-center gap-1 pt-0.5">
                    {EXPIRY_QUICK_DAYS.map((d) => (
                      <button
                        key={d}
                        type="button"
                        aria-pressed={keyExpiryDays === d}
                        onClick={() => setKeyExpiryDays(d)}
                        className={cn(
                          'flex-1 rounded-md border py-0.5 text-2xs font-medium tabular-nums transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                          keyExpiryDays === d
                            ? 'border-primary/40 bg-accent text-accent-foreground'
                            : 'bg-card text-muted-foreground hover:bg-muted hover:text-foreground',
                        )}
                      >
                        {d}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* One-Click Permission Presets */}
              <div className="space-y-2">
                <Label className="flex items-center gap-1.5">
                  <Sparkles className="size-3.5 text-primary" />
                  <span>{t('developer.presets.label')}</span>
                </Label>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {(['readOnly', 'mailAgent', 'events', 'full'] as const).map((presetKey) => {
                    const active = sameScopes(keyScopes, SCOPE_PRESETS[presetKey])
                    return (
                      <button
                        key={presetKey}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setKeyScopes([...SCOPE_PRESETS[presetKey]])}
                        className={cn(
                          'rounded-lg border px-3 py-2 text-xs font-medium text-left transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                          active
                            ? 'border-primary/40 bg-accent text-accent-foreground'
                            : 'bg-card hover:bg-muted text-foreground',
                        )}
                      >
                        {t(`developer.presets.${presetKey}`)}
                      </button>
                    )
                  })}
                </div>
              </div>

              {/* Granular Scope Selector */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <Label>{t('developer.keyScopes')}</Label>
                  <Badge variant="secondary" className="tabular-nums">
                    {keyScopes.length} / {scopeSchema.options.length}
                  </Badge>
                </div>
                <div className="grid sm:grid-cols-2 gap-1.5 max-h-52 overflow-y-auto rounded-lg border bg-muted/50 p-2.5">
                  {scopeSchema.options.map((scope) => {
                    const checked = keyScopes.includes(scope)
                    return (
                      <label
                        key={scope}
                        className={cn(
                          'flex items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs cursor-pointer transition-colors',
                          checked
                            ? 'border-primary/40 bg-card text-foreground'
                            : 'border-transparent hover:bg-card text-muted-foreground',
                        )}
                      >
                        <Checkbox
                          checked={checked}
                          onCheckedChange={(isChecked) =>
                            setKeyScopes((prev) =>
                              isChecked ? [...prev, scope] : prev.filter((s) => s !== scope),
                            )
                          }
                        />
                        <span className="font-mono text-2xs">{scope}</span>
                      </label>
                    )
                  })}
                </div>
              </div>

              <fieldset className="space-y-3">
                <legend className="text-sm font-medium">{t('developer.keyAccess')}</legend>
                <KeyAccessSelector
                  kind="domains"
                  ids={keyDomainIds}
                  options={keyDomains.map(({ id, name, status }) => ({ id, label: name, verified: status === 'verified' }))}
                  status={domainsQuery.status}
                  onChange={changeKeyDomains}
                />
                {keyDomainIds && !keyInboxIds && keyScopes.includes('providers:manage') && (
                  <p className="text-xs text-muted-foreground" role="note">{t('developer.keyProviderScopeHint')}</p>
                )}
                <KeyAccessSelector
                  kind="inboxes"
                  ids={keyInboxIds}
                  options={keyInboxes.map(({ id, email }) => ({ id, label: email }))}
                  status={inboxesQuery.status}
                  onChange={setKeyInboxIds}
                />
                {keyInboxIds && keyScopes.includes('inboxes:manage') && (
                  <p className="text-xs text-muted-foreground" role="note">{t('developer.keyInboxLimitHint')}</p>
                )}
              </fieldset>
            </DialogBody>

            <DialogFooter className="border-t bg-muted/40 px-6 py-3.5">
              <Button type="button" variant="outline" onClick={() => setKeyOpen(false)}>
                {t('common.cancel')}
              </Button>
              <Button type="submit" loading={busy} disabled={keyScopes.length === 0 || invalidAccess}>
                <KeyRound className="size-3.5" />
                <span>{t('common.create')}</span>
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Redesigned Create Webhook Subscription Modal */}
      <Dialog open={manager && subOpen} onOpenChange={setSubOpen}>
        <DialogContent padded={false} className="max-w-lg">
          <div className="border-b px-6 py-4">
            <DialogHeader icon={<TintedIcon icon={Webhook} tone="primary" />}>
              <DialogTitle>{t('developer.createSubscription')}</DialogTitle>
              <DialogDescription>{t('developer.webhooksSubtitle')}</DialogDescription>
            </DialogHeader>
          </div>

          <form onSubmit={handleCreateSub} className="flex flex-col flex-1 min-h-0 overflow-hidden">
            <DialogBody className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="sub-url">{t('developer.targetUrl')}</Label>
                <Input
                  id="sub-url"
                  type="url"
                  value={targetUrl}
                  onChange={(e) => setTargetUrl(e.target.value)}
                  placeholder={t('developer.targetUrlPlaceholder')}
                  required
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="sub-days">{t('developer.expiresInDays')}</Label>
                <div className="flex items-center gap-2">
                  <Input
                    id="sub-days"
                    type="number"
                    min={1}
                    max={365}
                    value={subDays}
                    onChange={(e) => setSubDays(e.target.value)}
                    className="w-28"
                  />
                  <div className="flex items-center gap-1 flex-1">
                    {EXPIRY_QUICK_DAYS.map((d) => (
                      <button
                        key={d}
                        type="button"
                        aria-pressed={subDays === d}
                        onClick={() => setSubDays(d)}
                        className={cn(
                          'flex-1 rounded-md border py-1 text-xs font-medium tabular-nums transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                          subDays === d
                            ? 'border-primary/40 bg-accent text-accent-foreground'
                            : 'bg-card text-muted-foreground hover:bg-muted hover:text-foreground',
                        )}
                      >
                        {d}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
              <div className="space-y-2">
                <Label>{t('developer.eventTypes')}</Label>
                <div className="grid grid-cols-2 gap-2">
                  {CORE_EVENT_TYPES.map((et) => {
                    const checked = subEvents.includes(et)
                    return (
                      <label
                        key={et}
                        className={cn(
                          'flex items-center gap-2 rounded-md border px-3 py-2 text-xs cursor-pointer transition-colors',
                          checked
                            ? 'border-primary/40 bg-accent text-accent-foreground'
                            : 'bg-card hover:bg-muted text-muted-foreground',
                        )}
                      >
                        <Checkbox
                          checked={checked}
                          onCheckedChange={(isChecked) =>
                            setSubEvents((prev) =>
                              isChecked ? [...prev, et] : prev.filter((item) => item !== et),
                            )
                          }
                        />
                        <span className="font-mono text-2xs">{et}</span>
                      </label>
                    )
                  })}
                </div>
              </div>
            </DialogBody>

            <DialogFooter className="border-t bg-muted/40 px-6 py-3.5">
              <Button type="button" variant="outline" onClick={() => setSubOpen(false)}>
                {t('common.cancel')}
              </Button>
              <Button type="submit" loading={busy} disabled={subEvents.length === 0}>
                <Webhook className="size-3.5" />
                <span>{t('common.create')}</span>
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  )
}

function ApiKeys({ organizationId, onCreate }: { organizationId: string; onCreate: () => void }) {
  const { t } = useTranslation()
  const { notify } = useToast()
  const queryClient = useQueryClient()
  const { locale, timezone } = usePreferences()
  const keysQuery = useSuspenseQuery(apiKeysOptions(organizationId))
  const inboxesQuery = useQuery(inboxesOptions(organizationId))
  const domainsQuery = useQuery({
    ...domainsOptions(organizationId),
    enabled: keysQuery.data.some(key => key.domainIds),
  })
  const domainNames = new Map(domainsQuery.data?.map(({ id, name }) => [id, name]))
  const inboxNames = new Map(inboxesQuery.data?.map(({ id, email }) => [id, email]))
  return (
    <Card>
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-3 space-y-0 pb-4 border-b">
        <div className="flex items-start gap-3">
          <TintedIcon icon={KeyRound} tone="neutral" />
          <div>
            <CardTitle>{t('developer.apiKeysTitle')}</CardTitle>
            <CardDescription>{t('developer.apiKeysSubtitle')}</CardDescription>
          </div>
        </div>
        <Button size="sm" onClick={onCreate}>
          <Plus className="size-3.5" />
          <span>{t('developer.createKey')}</span>
        </Button>
      </CardHeader>
      <CardContent className="pt-5">
        {keysQuery.data.length === 0 ? (
          <EmptyState
            icon={KeyRound}
            title={t('developer.noApiKeys')}
            description={t('developer.apiKeysSubtitle')}
            action={
              <Button size="sm" onClick={onCreate}>
                <Plus className="size-3.5" />
                <span>{t('developer.createKey')}</span>
              </Button>
            }
          />
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('developer.keyName')}</TableHead>
                <TableHead>{t('developer.keyPrefix')}</TableHead>
                <TableHead>{t('developer.keyScopes')}</TableHead>
                <TableHead className="text-right">{t('developer.keyRequests')}</TableHead>
                <TableHead>{t('developer.keyLastUsed')}</TableHead>
                <TableHead>{t('common.status')}</TableHead>
                <TableHead className="text-right">{t('common.actions')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {keysQuery.data.map((k) => (
                <TableRow key={k.id}>
                  <TableCell className="font-medium">
                    <div className="flex items-center gap-2.5">
                      <TintedIcon icon={KeyRound} tone={k.enabled ? 'primary' : 'neutral'} size="sm" />
                      <span>{k.name ?? k.id}</span>
                    </div>
                  </TableCell>
                  <TableCell>
                    <code className="rounded-md border bg-muted px-2 py-0.5 font-mono text-2xs">
                      {k.start ?? k.prefix ?? 'oai_'}…
                    </code>
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-wrap gap-1 max-w-64">
                      {k.scopes.slice(0, 3).map((s) => (
                        <Badge key={s} variant="outline" className="font-mono">
                          {s}
                        </Badge>
                      ))}
                      {k.scopes.length > 3 && (
                        <Badge variant="secondary">
                          +{k.scopes.length - 3}
                        </Badge>
                      )}
                    </div>
                    <KeyAccessSummary
                      domains={k.domainIds?.map((id) => domainNames.get(id) ?? id)}
                      inboxes={k.inboxIds?.map((id) => inboxNames.get(id) ?? id)}
                    />
                  </TableCell>
                  <TableCell className="text-right tabular-nums font-medium">
                    {formatNumber(k.requestsInWindow ?? 0, locale)}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground tabular-nums">
                    {k.lastRequest
                      ? `${formatDate(new Date(k.lastRequest), locale, timezone, { month: 'short', day: 'numeric' })} ${formatTime(new Date(k.lastRequest), locale, timezone)}`
                      : t('developer.keyNeverUsed')}
                  </TableCell>
                  <TableCell>
                    <StatusPulse
                      tone={k.enabled ? 'healthy' : 'neutral'}
                      label={k.enabled ? t('common.active') : t('developer.keyRevoked')}
                    />
                  </TableCell>
                  <TableCell className="text-right">
                    {k.enabled && (
                      <ActionButton
                        variant="ghost"
                        size="sm"
                        className="text-destructive hover:text-destructive hover:bg-destructive-soft"
                        onClick={async () => {
                          await revokeApiKey({ data: { organizationId, keyId: k.id } })
                          void queryClient.invalidateQueries({ queryKey: ['api-keys', organizationId] })
                          void queryClient.invalidateQueries({ queryKey: ['mcp-event-subs', organizationId] })
                          notify(t('common.savedSuccessfully'), 'success')
                        }}
                      >
                        {t('common.revoke')}
                      </ActionButton>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  )
}

function OAuthPanel() {
  const { t } = useTranslation()
  const { notify } = useToast()
  const queryClient = useQueryClient()
  const { isPlatformAdmin } = useWorkspace()
  const [oauthGrantsQuery, oauthClientsQuery] = useSuspenseQueries({ queries: [grantsOptions, clientsOptions] })
  return (
    <>
      <Card>
        <CardHeader className="pb-4 border-b">
          <div className="flex items-start gap-3">
            <TintedIcon icon={ShieldCheck} tone="neutral" />
            <div>
              <CardTitle>{t('developer.oauthGrants')}</CardTitle>
              <CardDescription>{t('developer.oauthSubtitle')}</CardDescription>
            </div>
          </div>
        </CardHeader>
        <CardContent className="pt-5">
          {(oauthGrantsQuery.data?.length ?? 0) === 0 ? (
            <EmptyState icon={ShieldCheck} title={t('developer.noOauthGrants')} />
          ) : (
            <div className="space-y-2.5">
              {oauthGrantsQuery.data.map((grant) => (
                <div
                  key={grant.id}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card px-4 py-3 text-xs"
                >
                  <div className="flex items-start gap-3 min-w-0">
                    <LetterAvatar text={grant.clientName ?? grant.clientId} size="sm" />
                    <div className="space-y-1.5 min-w-0">
                      <p className="font-medium text-sm">{grant.clientName ?? grant.clientId}</p>
                      <div className="flex flex-wrap gap-1">
                        {grant.scopes.map((s) => (
                          <Badge key={s} variant="outline" className="font-mono">
                            {s}
                          </Badge>
                        ))}
                      </div>
                    </div>
                  </div>
                  <ActionButton
                    variant="outline"
                    size="sm"
                    className="text-destructive hover:text-destructive hover:bg-destructive/10"
                    onClick={async () => {
                      await revokeOAuthGrant({ data: { grantId: grant.id } })
                      void queryClient.invalidateQueries({ queryKey: ['oauth-grants'] })
                      void queryClient.invalidateQueries({ queryKey: ['mcp-event-subs'] })
                      notify(t('common.savedSuccessfully'), 'success')
                    }}
                  >
                    {t('common.revoke')}
                  </ActionButton>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex-row flex-wrap items-center justify-between gap-3 space-y-0">
          <CardTitle>{t('developer.oauthClients')}</CardTitle>
          {isPlatformAdmin && <OAuthRegistration />}
        </CardHeader>
        <CardContent>
          {(oauthClientsQuery.data?.length ?? 0) === 0 ? (
            <p className="text-xs text-muted-foreground py-4 text-center">{t('developer.noOauthClients')}</p>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2">
              {oauthClientsQuery.data.map((c) => (
                <div
                  key={c.id}
                  className="flex items-center justify-between gap-3 rounded-lg border px-4 py-3 text-xs"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <TintedIcon icon={ShieldCheck} tone="neutral" size="sm" />
                    <div className="min-w-0">
                      <p className="font-medium truncate">{c.name ?? c.id}</p>
                      <p className="font-mono text-2xs text-muted-foreground truncate">{c.id}</p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <CopyButton value={c.id} />
                    <StatusPulse
                      tone={c.disabled ? 'neutral' : 'healthy'}
                      label={c.disabled ? t('common.disabled') : t('common.active')}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </>
  )
}

function WebhookSubscriptions({ organizationId, onCreate }: { organizationId: string; onCreate: () => void }) {
  const { t } = useTranslation()
  const { notify } = useToast()
  const queryClient = useQueryClient()
  const { locale, timezone } = usePreferences()
  const subsQuery = useSuspenseQuery(subscriptionsOptions(organizationId))
  const [selectedSubId, setSelectedSubId] = useState<string | null>(null)
  const deliveries = (subscriptionId: string | null) => ({
    queryKey: ['webhook-deliveries', organizationId, subscriptionId],
    enabled: Boolean(subscriptionId),
    queryFn: () => listWebhookDeliveries({ data: { organizationId, subscriptionId: subscriptionId!, limit: 25 } }),
  })
  const deliveriesQuery = useQuery(deliveries(selectedSubId))
  return (
    <Card>
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-3 space-y-0 pb-4 border-b">
        <div className="flex items-start gap-3">
          <TintedIcon icon={Webhook} tone="neutral" />
          <div>
            <CardTitle>{t('developer.webhooksTitle')}</CardTitle>
            <CardDescription>{t('developer.webhooksSubtitle')}</CardDescription>
          </div>
        </div>
        <Button size="sm" onClick={onCreate}>
          <Plus className="size-3.5" />
          <span>{t('developer.createSubscription')}</span>
        </Button>
      </CardHeader>
      <CardContent className="pt-5 space-y-4">
        {(subsQuery.data?.items.length ?? 0) === 0 ? (
          <EmptyState
            icon={Webhook}
            title={t('developer.noSubscriptions')}
            description={t('developer.webhooksSubtitle')}
            action={
              <Button size="sm" onClick={onCreate}>
                <Plus className="size-3.5" />
                <span>{t('developer.createSubscription')}</span>
              </Button>
            }
          />
        ) : (
          <div className="space-y-3">
            {subsQuery.data!.items.map((sub) => {
              const selected = selectedSubId === sub.id
              return (
                <div
                  key={sub.id}
                  className={cn(
                    'flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3.5 text-xs transition-colors',
                    selected ? 'border-primary/40 bg-accent/50' : 'bg-card',
                  )}
                >
                  <div className="flex items-start gap-3 min-w-0 flex-1">
                    <TintedIcon icon={Webhook} tone={sub.revokedAt ? 'neutral' : 'primary'} size="sm" className="mt-0.5" />
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <code className="font-mono text-xs font-medium truncate">{sub.targetUrl}</code>
                        <StatusPulse
                          tone={sub.revokedAt ? 'neutral' : 'healthy'}
                          label={sub.revokedAt ? t('developer.keyRevoked') : t('common.active')}
                        />
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {sub.eventTypes.map((et) => (
                          <Badge key={et} variant="outline" className="font-mono">
                            {et}
                          </Badge>
                        ))}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <Button
                      variant={selected ? 'secondary' : 'outline'}
                      size="sm"
                      aria-expanded={selected}
                      onMouseEnter={() => void queryClient.prefetchQuery(deliveries(sub.id))}
                      onFocus={() => void queryClient.prefetchQuery(deliveries(sub.id))}
                      onClick={() => setSelectedSubId(selected ? null : sub.id)}
                    >
                      {t('developer.deliveries')}
                    </Button>
                    {!sub.revokedAt && (
                      <>
                        <ActionButton
                          variant="ghost"
                          size="sm"
                          onClick={async () => {
                            await renewEventSubscription({
                              data: {
                                organizationId,
                                subscriptionId: sub.id,
                                expiresAt: new Date(Date.now() + 30 * 86400_000).toISOString(),
                              },
                            })
                            void queryClient.invalidateQueries({ queryKey: ['event-subs', organizationId] })
                            notify(t('common.savedSuccessfully'), 'success')
                          }}
                        >
                          <RefreshCw className="size-3" />
                          <span>{t('common.renew')}</span>
                        </ActionButton>
                        <ActionButton
                          variant="ghost"
                          size="sm"
                          className="text-destructive hover:text-destructive hover:bg-destructive-soft"
                          onClick={async () => {
                            await revokeEventSubscription({ data: { organizationId, subscriptionId: sub.id } })
                            void queryClient.invalidateQueries({ queryKey: ['event-subs', organizationId] })
                            notify(t('common.savedSuccessfully'), 'success')
                          }}
                        >
                          {t('common.revoke')}
                        </ActionButton>
                      </>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}

        {selectedSubId && (
          <div className="rounded-lg border bg-muted/50 p-4 space-y-2.5">
            <p className="eyebrow">{t('developer.deliveries')}</p>
            {deliveriesQuery.isLoading ? (
              <Skeleton role="status" aria-label={t('common.loading')} className="h-4 w-52 max-w-full" />
            ) : deliveriesQuery.isLoadingError ? (
              <p role="alert">{t('common.unexpectedError')}</p>
            ) : (deliveriesQuery.data?.items.length ?? 0) === 0 ? (
              <p className="text-xs text-muted-foreground">{t('developer.noDeliveries')}</p>
            ) : (
              <div className="divide-y rounded-lg border bg-card">
                {deliveriesQuery.data!.items.map((d) => (
                  <div key={d.id} className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs">
                    <div className="flex items-center gap-2">
                      <StatusPulse
                        tone={d.status === 'delivered' ? 'healthy' : d.status === 'failed' ? 'error' : 'warning'}
                        label={d.status}
                      />
                      {d.responseStatus && (
                        <Badge variant="outline" className="font-mono">
                          {t('developer.httpStatus', { code: d.responseStatus })}
                        </Badge>
                      )}
                      <span className="text-muted-foreground">{t('developer.attempts', { count: d.attemptCount })}</span>
                    </div>
                    <span className="text-muted-foreground tabular-nums">
                      {formatDate(new Date(d.createdAt), locale, timezone, { month: 'short', day: 'numeric' })}{' '}
                      {formatTime(new Date(d.createdAt), locale, timezone)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  )
}
