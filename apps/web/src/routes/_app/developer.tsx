import { formatDate, formatNumber, formatTime } from '@openagentinbox/i18n'
import { scopeSchema, type Scope } from '@openagentinbox/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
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
import { LetterAvatar, StatusPulse, TintedIcon } from '@/components/brand-icons'
import { CopyButton } from '@/components/copy-button'
import { EmptyState, PageHeader } from '@/components/page-header'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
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
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useToast } from '@/components/ui/toast'
import { usePreferences } from '@/lib/preferences'
import { cn } from '@/lib/utils'
import { useWorkspace } from '@/lib/workspace'
import { createScopedApiKey, listApiKeys, revokeApiKey } from '@/server/api-keys.functions'
import {
  createEventSubscription,
  listEvents,
  listEventSubscriptions,
  listWebhookDeliveries,
  renewEventSubscription,
  revokeEventSubscription,
} from '@/server/events.functions'
import { listInboxes } from '@/server/inboxes.functions'
import { listOAuthClients, listOAuthGrants, revokeOAuthGrant } from '@/server/oauth.functions'

export const Route = createFileRoute('/_app/developer')({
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
  mailAgent: [
    'inboxes:read',
    'messages:read',
    'messages:send',
    'drafts:manage',
    'attachments:read',
    'labels:manage',
    'events:read',
    'events:manage',
  ],
  events: ['inboxes:read', 'messages:read', 'events:read', 'events:manage'],
  full: [...scopeSchema.options],
}

const EXPIRY_QUICK_DAYS = ['7', '30', '90', '365'] as const

function sameScopes(a: Scope[], b: Scope[]) {
  if (a.length !== b.length) return false
  const set = new Set(a)
  return b.every((s) => set.has(s))
}

function DeveloperPage() {
  const { t } = useTranslation()
  const { notify } = useToast()
  const { locale, timezone } = usePreferences()
  const { organizationId } = useWorkspace()
  const queryClient = useQueryClient()

  // API Key creation state
  const [keyOpen, setKeyOpen] = useState(false)
  const [keyName, setKeyName] = useState('')
  const [keyScopes, setKeyScopes] = useState<Scope[]>(SCOPE_PRESETS.mailAgent)
  const [keyInboxIds, setKeyInboxIds] = useState<string[]>([])
  const [keyExpiryDays, setKeyExpiryDays] = useState('90')
  const [issuedSecret, setIssuedSecret] = useState<string | null>(null)

  // Webhook subscription state
  const [subOpen, setSubOpen] = useState(false)
  const [targetUrl, setTargetUrl] = useState('')
  const [subEvents, setSubEvents] = useState<string[]>(['message.received'])
  const [subDays, setSubDays] = useState('30')
  const [issuedWebhookSecret, setIssuedWebhookSecret] = useState<string | null>(null)
  const [selectedSubId, setSelectedSubId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const inboxesQuery = useQuery({
    queryKey: ['inboxes', organizationId],
    enabled: Boolean(organizationId),
    queryFn: () => listInboxes({ data: { organizationId: organizationId! } }),
  })
  const keysQuery = useQuery({
    queryKey: ['api-keys', organizationId],
    enabled: Boolean(organizationId),
    queryFn: () => listApiKeys({ data: { organizationId: organizationId! } }),
  })
  const oauthClientsQuery = useQuery({
    queryKey: ['oauth-clients'],
    queryFn: () => listOAuthClients(),
  })
  const oauthGrantsQuery = useQuery({
    queryKey: ['oauth-grants'],
    queryFn: () => listOAuthGrants(),
  })
  const subsQuery = useQuery({
    queryKey: ['event-subs', organizationId],
    enabled: Boolean(organizationId),
    queryFn: () => listEventSubscriptions({ data: { organizationId: organizationId!, limit: 50 } }),
  })
  const eventsQuery = useQuery({
    queryKey: ['events-recent', organizationId],
    enabled: Boolean(organizationId),
    queryFn: () => listEvents({ data: { organizationId: organizationId!, limit: 20 } }),
  })
  const deliveriesQuery = useQuery({
    queryKey: ['webhook-deliveries', organizationId, selectedSubId],
    enabled: Boolean(organizationId && selectedSubId),
    queryFn: () =>
      listWebhookDeliveries({ data: { organizationId: organizationId!, subscriptionId: selectedSubId!, limit: 25 } }),
  })

  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://your-domain.example'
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
    if (!organizationId || keyScopes.length === 0) return
    setBusy(true)
    try {
      const days = Math.max(1, Math.min(365, Number(keyExpiryDays) || 90))
      const created = await createScopedApiKey({
        data: {
          organizationId,
          name: keyName.trim(),
          scopes: keyScopes,
          ...(keyInboxIds.length > 0 ? { inboxIds: keyInboxIds } : {}),
          expiresIn: days * 86400,
        },
      })
      setIssuedSecret(created.key)
      setKeyOpen(false)
      setKeyName('')
      setKeyInboxIds([])
      void queryClient.invalidateQueries({ queryKey: ['api-keys', organizationId] })
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  async function handleCreateSub(event: FormEvent) {
    event.preventDefault()
    if (!organizationId || subEvents.length === 0) return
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
    <div className="mx-auto max-w-6xl px-4 sm:px-6 py-6 space-y-6 animate-page-in" data-route="developer">
      <PageHeader
        icon={KeyRound}
        tone="violet"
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

      {issuedSecret && (
        <Alert variant="warning" className="rounded-xl border-amber-500/35 bg-amber-500/[0.07]">
          <ShieldAlert className="size-4 text-amber-600 dark:text-amber-300" />
          <AlertTitle className="font-semibold">{t('developer.keyCreatedNotice')}</AlertTitle>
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

      {issuedWebhookSecret && (
        <Alert variant="warning" className="rounded-xl border-amber-500/35 bg-amber-500/[0.07]">
          <ShieldAlert className="size-4 text-amber-600 dark:text-amber-300" />
          <AlertTitle className="font-semibold">{t('developer.signingSecretNotice')}</AlertTitle>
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

      <Tabs defaultValue="apiKeys">
        <TabsList>
          <TabsTrigger value="apiKeys" className="gap-1.5">
            <KeyRound className="size-3.5" />
            <span>{t('developer.tabs.apiKeys')}</span>
            {activeKeyCount > 0 && (
              <Badge variant="violet" className="px-1.5 py-0 text-[10px]">
                {activeKeyCount}
              </Badge>
            )}
          </TabsTrigger>
          <TabsTrigger value="mcp" className="gap-1.5">
            <Cpu className="size-3.5" />
            <span>{t('developer.tabs.mcp')}</span>
          </TabsTrigger>
          <TabsTrigger value="oauth" className="gap-1.5">
            <ShieldCheck className="size-3.5" />
            <span>{t('developer.tabs.oauth')}</span>
          </TabsTrigger>
          <TabsTrigger value="webhooks" className="gap-1.5">
            <Webhook className="size-3.5" />
            <span>{t('developer.tabs.webhooks')}</span>
            {activeSubCount > 0 && (
              <Badge variant="info" className="px-1.5 py-0 text-[10px]">
                {activeSubCount}
              </Badge>
            )}
          </TabsTrigger>
        </TabsList>

        {/* API Keys */}
        <TabsContent value="apiKeys">
          <Card>
            <CardHeader className="flex-row flex-wrap items-center justify-between gap-3 space-y-0 pb-4 border-b border-border/60">
              <div className="flex items-start gap-3">
                <TintedIcon icon={KeyRound} tone="violet" />
                <div>
                  <CardTitle className="text-base">{t('developer.apiKeysTitle')}</CardTitle>
                  <CardDescription>{t('developer.apiKeysSubtitle')}</CardDescription>
                </div>
              </div>
              <Button size="sm" onClick={() => setKeyOpen(true)} disabled={!organizationId}>
                <Plus className="size-3.5" />
                <span>{t('developer.createKey')}</span>
              </Button>
            </CardHeader>
            <CardContent className="pt-5">
              {(keysQuery.data?.length ?? 0) === 0 ? (
                <EmptyState
                  icon={KeyRound}
                  tone="violet"
                  title={t('developer.noApiKeys')}
                  description={t('developer.apiKeysSubtitle')}
                  action={
                    <Button size="sm" onClick={() => setKeyOpen(true)} disabled={!organizationId}>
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
                    {keysQuery.data!.map((k) => (
                      <TableRow key={k.id} className="hover:bg-accent/40 transition-colors">
                        <TableCell className="font-semibold">
                          <div className="flex items-center gap-2.5">
                            <TintedIcon icon={KeyRound} tone={k.enabled ? 'violet' : 'slate'} size="sm" />
                            <span>{k.name ?? k.id}</span>
                          </div>
                        </TableCell>
                        <TableCell>
                          <code className="rounded-md border border-border/80 bg-muted/60 px-2 py-0.5 font-mono text-[11px]">
                            {k.start ?? k.prefix ?? 'oai_'}…
                          </code>
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-wrap gap-1 max-w-64">
                            {k.scopes.slice(0, 3).map((s) => (
                              <Badge key={s} variant="outline" className="text-[10px] font-mono">
                                {s}
                              </Badge>
                            ))}
                            {k.scopes.length > 3 && (
                              <Badge variant="violet" className="text-[10px]">
                                +{k.scopes.length - 3}
                              </Badge>
                            )}
                          </div>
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
                            <Button
                              variant="ghost"
                              size="sm"
                              className="text-destructive hover:text-destructive hover:bg-destructive/10"
                              onClick={async () => {
                                if (!organizationId) return
                                await revokeApiKey({ data: { organizationId, keyId: k.id } })
                                void queryClient.invalidateQueries({ queryKey: ['api-keys', organizationId] })
                                notify(t('common.savedSuccessfully'), 'success')
                              }}
                            >
                              {t('common.revoke')}
                            </Button>
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* MCP Server */}
        <TabsContent value="mcp">
          <Card className="overflow-hidden">
            <CardHeader className="border-b border-border/60 bg-gradient-to-r from-violet-500/[0.06] via-indigo-500/[0.04] to-transparent pb-4">
              <div className="flex items-start gap-3">
                <TintedIcon icon={Cpu} tone="violet" size="lg" />
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <CardTitle className="text-base">{t('developer.mcpTitle')}</CardTitle>
                    <Badge variant="violet" className="font-mono text-[10px]">
                      Streamable HTTP
                    </Badge>
                  </div>
                  <CardDescription>{t('developer.mcpSubtitle')}</CardDescription>
                </div>
              </div>
            </CardHeader>
            <CardContent className="pt-5 space-y-5">
              {/* Endpoint Pill */}
              <div className="code-surface rounded-xl border p-3.5 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <Terminal className="size-4 text-cyan-400 shrink-0" />
                  <div className="min-w-0">
                    <p className="text-[10px] font-medium uppercase tracking-wider text-slate-400">
                      {t('developer.mcpEndpointLabel')}
                    </p>
                    <code className="font-mono text-sm text-indigo-200 break-all">{mcpUrl}</code>
                  </div>
                </div>
                <CopyButton value={mcpUrl} className="bg-white/10 border-white/15 text-white hover:bg-white/20" />
              </div>

              {/* Config JSON Block */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <Label className="text-xs font-semibold">{t('developer.mcpConfigSnippet')}</Label>
                  <CopyButton value={mcpSnippet} />
                </div>
                <div className="code-surface rounded-xl border overflow-hidden">
                  <div className="flex items-center gap-1.5 px-3.5 py-2 border-b border-white/10 bg-white/[0.03]">
                    <span className="size-2.5 rounded-full bg-rose-400/80" />
                    <span className="size-2.5 rounded-full bg-amber-400/80" />
                    <span className="size-2.5 rounded-full bg-emerald-400/80" />
                    <span className="ml-2 font-mono text-[10px] text-slate-400">mcp.json</span>
                  </div>
                  <pre className="p-4 font-mono text-xs leading-relaxed overflow-x-auto text-slate-100">{mcpSnippet}</pre>
                </div>
              </div>

              {/* Tools Overview */}
              <div className="rounded-xl border border-indigo-500/20 bg-indigo-500/[0.04] p-4 flex items-start gap-3">
                <TintedIcon icon={Sparkles} tone="indigo" size="sm" className="mt-0.5" />
                <div className="space-y-1">
                  <p className="text-xs font-semibold text-foreground">{t('developer.mcpToolsOverview')}</p>
                  <p className="text-xs text-muted-foreground leading-relaxed">{t('developer.mcpToolsList')}</p>
                </div>
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        {/* OAuth 2.1 */}
        <TabsContent value="oauth" className="space-y-5">
          <Card>
            <CardHeader className="pb-4 border-b border-border/60">
              <div className="flex items-start gap-3">
                <TintedIcon icon={ShieldCheck} tone="emerald" />
                <div>
                  <CardTitle className="text-base">{t('developer.oauthGrants')}</CardTitle>
                  <CardDescription>{t('developer.oauthSubtitle')}</CardDescription>
                </div>
              </div>
            </CardHeader>
            <CardContent className="pt-5">
              {(oauthGrantsQuery.data?.length ?? 0) === 0 ? (
                <EmptyState icon={ShieldCheck} tone="emerald" title={t('developer.noOauthGrants')} />
              ) : (
                <div className="space-y-2.5">
                  {oauthGrantsQuery.data!.map((grant) => (
                    <div
                      key={grant.id}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/80 bg-card/60 px-4 py-3 text-xs hover:border-primary/35 transition-colors"
                    >
                      <div className="flex items-start gap-3 min-w-0">
                        <LetterAvatar text={grant.clientName ?? grant.clientId} size="sm" />
                        <div className="space-y-1.5 min-w-0">
                          <p className="font-semibold text-sm">{grant.clientName ?? grant.clientId}</p>
                          <div className="flex flex-wrap gap-1">
                            {grant.scopes.map((s) => (
                              <Badge key={s} variant="outline" className="font-mono text-[10px]">
                                {s}
                              </Badge>
                            ))}
                          </div>
                        </div>
                      </div>
                      <Button
                        variant="outline"
                        size="sm"
                        className="text-destructive hover:text-destructive hover:bg-destructive/10"
                        onClick={async () => {
                          await revokeOAuthGrant({ data: { grantId: grant.id } })
                          void queryClient.invalidateQueries({ queryKey: ['oauth-grants'] })
                          notify(t('common.savedSuccessfully'), 'success')
                        }}
                      >
                        {t('common.revoke')}
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">{t('developer.oauthClients')}</CardTitle>
            </CardHeader>
            <CardContent>
              {(oauthClientsQuery.data?.length ?? 0) === 0 ? (
                <p className="text-xs text-muted-foreground py-4 text-center">{t('developer.noOauthClients')}</p>
              ) : (
                <div className="grid gap-3 sm:grid-cols-2">
                  {oauthClientsQuery.data!.map((c) => (
                    <div
                      key={c.id}
                      className="flex items-center justify-between gap-3 rounded-xl border border-border/80 bg-muted/25 px-4 py-3 text-xs"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <TintedIcon icon={ShieldCheck} tone="indigo" size="sm" />
                        <div className="min-w-0">
                          <p className="font-semibold truncate">{c.name ?? c.id}</p>
                          <p className="font-mono text-[11px] text-muted-foreground truncate">{c.id}</p>
                        </div>
                      </div>
                      <StatusPulse
                        tone={c.disabled ? 'neutral' : 'healthy'}
                        label={c.disabled ? t('common.disabled') : t('common.active')}
                      />
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* Events & Webhooks */}
        <TabsContent value="webhooks" className="space-y-5">
          <Card>
            <CardHeader className="flex-row flex-wrap items-center justify-between gap-3 space-y-0 pb-4 border-b border-border/60">
              <div className="flex items-start gap-3">
                <TintedIcon icon={Webhook} tone="cyan" />
                <div>
                  <CardTitle className="text-base">{t('developer.webhooksTitle')}</CardTitle>
                  <CardDescription>{t('developer.webhooksSubtitle')}</CardDescription>
                </div>
              </div>
              <Button size="sm" onClick={() => setSubOpen(true)} disabled={!organizationId}>
                <Plus className="size-3.5" />
                <span>{t('developer.createSubscription')}</span>
              </Button>
            </CardHeader>
            <CardContent className="pt-5 space-y-4">
              {(subsQuery.data?.items.length ?? 0) === 0 ? (
                <EmptyState
                  icon={Webhook}
                  tone="cyan"
                  title={t('developer.noSubscriptions')}
                  description={t('developer.webhooksSubtitle')}
                  action={
                    <Button size="sm" onClick={() => setSubOpen(true)} disabled={!organizationId}>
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
                          'flex flex-wrap items-center justify-between gap-3 rounded-xl border p-3.5 text-xs transition-all',
                          selected
                            ? 'border-primary/50 bg-primary/[0.04] shadow-2xs'
                            : 'border-border/80 bg-card/60 hover:border-border',
                        )}
                      >
                        <div className="flex items-start gap-3 min-w-0 flex-1">
                          <TintedIcon icon={Webhook} tone={sub.revokedAt ? 'slate' : 'cyan'} size="sm" className="mt-0.5" />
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
                                <Badge key={et} variant="outline" className="font-mono text-[10px]">
                                  {et}
                                </Badge>
                              ))}
                            </div>
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <Button
                            variant={selected ? 'default' : 'outline'}
                            size="sm"
                            onClick={() => setSelectedSubId(selected ? null : sub.id)}
                          >
                            {t('developer.deliveries')}
                          </Button>
                          {!sub.revokedAt && (
                            <>
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={async () => {
                                  if (!organizationId) return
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
                              </Button>
                              <Button
                                variant="ghost"
                                size="sm"
                                className="text-destructive hover:text-destructive hover:bg-destructive/10"
                                onClick={async () => {
                                  if (!organizationId) return
                                  await revokeEventSubscription({ data: { organizationId, subscriptionId: sub.id } })
                                  void queryClient.invalidateQueries({ queryKey: ['event-subs', organizationId] })
                                  notify(t('common.savedSuccessfully'), 'success')
                                }}
                              >
                                {t('common.revoke')}
                              </Button>
                            </>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}

              {selectedSubId && (
                <div className="rounded-xl border border-border/80 bg-muted/25 p-4 space-y-2.5 animate-page-in">
                  <p className="text-xs font-semibold">{t('developer.deliveries')}</p>
                  {(deliveriesQuery.data?.items.length ?? 0) === 0 ? (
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
                              <Badge variant="outline" className="font-mono text-[10px]">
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

          <Card>
            <CardHeader className="pb-3">
              <div className="flex items-center gap-2.5">
                <TintedIcon icon={Activity} tone="indigo" size="sm" />
                <CardTitle className="text-base">{t('developer.recentEvents')}</CardTitle>
              </div>
            </CardHeader>
            <CardContent>
              {(eventsQuery.data?.items.length ?? 0) === 0 ? (
                <p className="text-xs text-muted-foreground py-4 text-center">{t('developer.noEvents')}</p>
              ) : (
                <div className="divide-y rounded-xl border border-border/80 overflow-hidden">
                  {eventsQuery.data!.items.map((ev) => (
                    <div key={ev.id} className="flex items-center justify-between gap-2 px-3.5 py-2.5 text-xs hover:bg-accent/35 transition-colors">
                      <div className="flex items-center gap-2.5">
                        <span className="size-2 rounded-full bg-primary/70 shrink-0" />
                        <Badge variant="outline" className="font-mono text-[11px]">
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
      <Dialog open={keyOpen} onOpenChange={setKeyOpen}>
        <DialogContent padded={false} className="max-w-2xl">
          <div className="border-b border-border/80 bg-muted/35 px-6 py-4">
            <DialogHeader icon={<TintedIcon icon={KeyRound} tone="violet" />}>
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
                        onClick={() => setKeyExpiryDays(d)}
                        className={cn(
                          'flex-1 rounded-md border py-0.5 text-[11px] font-medium tabular-nums transition-colors cursor-pointer',
                          keyExpiryDays === d
                            ? 'border-primary bg-primary/10 text-primary'
                            : 'border-border/70 bg-muted/40 text-muted-foreground hover:text-foreground',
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
                  <Sparkles className="size-3.5 text-violet-500" />
                  <span>{t('developer.presets.label')}</span>
                </Label>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {(['readOnly', 'mailAgent', 'events', 'full'] as const).map((presetKey) => {
                    const active = sameScopes(keyScopes, SCOPE_PRESETS[presetKey])
                    return (
                      <button
                        key={presetKey}
                        type="button"
                        onClick={() => setKeyScopes([...SCOPE_PRESETS[presetKey]])}
                        className={cn(
                          'rounded-xl border px-3 py-2 text-xs font-medium text-left transition-all cursor-pointer',
                          active
                            ? 'border-primary bg-primary/10 text-primary shadow-2xs ring-1 ring-primary/25'
                            : 'border-border/80 bg-card hover:border-primary/40 hover:bg-accent/40 text-foreground',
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
                  <Badge variant="violet" className="text-[10px] tabular-nums">
                    {keyScopes.length} / {scopeSchema.options.length}
                  </Badge>
                </div>
                <div className="grid sm:grid-cols-2 gap-1.5 max-h-52 overflow-y-auto rounded-xl border border-border/80 bg-muted/20 p-2.5">
                  {scopeSchema.options.map((scope) => {
                    const checked = keyScopes.includes(scope)
                    return (
                      <label
                        key={scope}
                        className={cn(
                          'flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs cursor-pointer transition-colors',
                          checked
                            ? 'border-primary/40 bg-primary/[0.06] text-foreground'
                            : 'border-transparent hover:bg-accent/50 text-muted-foreground',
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
                        <span className="font-mono text-[11px]">{scope}</span>
                      </label>
                    )
                  })}
                </div>
              </div>

              {(inboxesQuery.data?.length ?? 0) > 0 && (
                <div className="space-y-2">
                  <Label>{t('developer.keyInboxScope')}</Label>
                  <div className="flex flex-wrap gap-2">
                    {inboxesQuery.data!.map((inbox) => {
                      const selected = keyInboxIds.includes(inbox.id)
                      return (
                        <label
                          key={inbox.id}
                          className={cn(
                            'inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs cursor-pointer transition-colors',
                            selected
                              ? 'border-primary/50 bg-primary/10 text-foreground'
                              : 'border-border/80 bg-card hover:bg-accent/50',
                          )}
                        >
                          <Checkbox
                            checked={selected}
                            onCheckedChange={(isChecked) =>
                              setKeyInboxIds((prev) =>
                                isChecked ? [...prev, inbox.id] : prev.filter((id) => id !== inbox.id),
                              )
                            }
                          />
                          <Inbox className="size-3 text-muted-foreground" />
                          <span className="font-mono text-[11px]">{inbox.email}</span>
                        </label>
                      )
                    })}
                  </div>
                </div>
              )}
            </DialogBody>

            <DialogFooter className="border-t border-border/80 bg-muted/25 px-6 py-3.5">
              <Button type="button" variant="outline" onClick={() => setKeyOpen(false)}>
                {t('common.cancel')}
              </Button>
              <Button type="submit" disabled={busy || keyScopes.length === 0}>
                <KeyRound className="size-3.5" />
                <span>{busy ? t('common.creating') : t('common.create')}</span>
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Redesigned Create Webhook Subscription Modal */}
      <Dialog open={subOpen} onOpenChange={setSubOpen}>
        <DialogContent padded={false} className="max-w-lg">
          <div className="border-b border-border/80 bg-muted/35 px-6 py-4">
            <DialogHeader icon={<TintedIcon icon={Webhook} tone="cyan" />}>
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
                        onClick={() => setSubDays(d)}
                        className={cn(
                          'flex-1 rounded-md border py-1 text-xs font-medium tabular-nums transition-colors cursor-pointer',
                          subDays === d
                            ? 'border-primary bg-primary/10 text-primary'
                            : 'border-border/70 bg-muted/40 text-muted-foreground hover:text-foreground',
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
                          'flex items-center gap-2 rounded-xl border px-3 py-2 text-xs cursor-pointer transition-colors',
                          checked
                            ? 'border-cyan-500/50 bg-cyan-500/[0.07] text-foreground'
                            : 'border-border/80 bg-card hover:bg-accent/50 text-muted-foreground',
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
                        <span className="font-mono text-[11px]">{et}</span>
                      </label>
                    )
                  })}
                </div>
              </div>
            </DialogBody>

            <DialogFooter className="border-t border-border/80 bg-muted/25 px-6 py-3.5">
              <Button type="button" variant="outline" onClick={() => setSubOpen(false)}>
                {t('common.cancel')}
              </Button>
              <Button type="submit" disabled={busy || subEvents.length === 0}>
                <Webhook className="size-3.5" />
                <span>{busy ? t('common.creating') : t('common.create')}</span>
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  )
}
