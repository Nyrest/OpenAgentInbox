import { formatDate, formatNumber, formatTime } from '@openagentinbox/i18n'
import { scopeSchema, type Scope } from '@openagentinbox/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import { ExternalLink, KeyRound, Plus, RefreshCw, ShieldAlert, Webhook } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { CopyButton } from '@/components/copy-button'
import { EmptyState, PageHeader } from '@/components/page-header'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useToast } from '@/components/ui/toast'
import { usePreferences } from '@/lib/preferences'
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

function DeveloperPage() {
  const { t } = useTranslation()
  const { notify } = useToast()
  const { locale, timezone } = usePreferences()
  const { organizationId } = useWorkspace()
  const queryClient = useQueryClient()

  // API Key creation state
  const [keyOpen, setKeyOpen] = useState(false)
  const [keyName, setKeyName] = useState('')
  const [keyScopes, setKeyScopes] = useState<Scope[]>(['inboxes:read', 'messages:read', 'messages:send'])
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

  return (
    <div className="mx-auto max-w-6xl px-4 sm:px-6 py-6 space-y-6" data-route="developer">
      <PageHeader
        title={t('developer.title')}
        description={t('developer.subtitle')}
        actions={
          <>
            <Button variant="outline" size="sm" asChild>
              <a href="/api/docs" target="_blank" rel="noreferrer">
                <span>{t('developer.openScalarDocs')}</span>
                <ExternalLink className="size-3.5" />
              </a>
            </Button>
            <Button variant="ghost" size="sm" asChild>
              <a href="/api/openapi.json" target="_blank" rel="noreferrer">
                <span>{t('developer.downloadOpenApi')}</span>
                <ExternalLink className="size-3.5" />
              </a>
            </Button>
          </>
        }
      />

      {issuedSecret && (
        <Alert variant="warning">
          <ShieldAlert className="size-4" />
          <AlertTitle>{t('developer.keyCreatedNotice')}</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2 mt-2">
            <code className="font-mono text-xs break-all select-all bg-background/80 px-2 py-1 rounded border">
              {issuedSecret}
            </code>
            <div className="flex items-center gap-1.5">
              <CopyButton value={issuedSecret} />
              <Button variant="ghost" size="sm" onClick={() => setIssuedSecret(null)}>
                {t('common.close')}
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}

      {issuedWebhookSecret && (
        <Alert variant="warning">
          <ShieldAlert className="size-4" />
          <AlertTitle>{t('developer.signingSecretNotice')}</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2 mt-2">
            <code className="font-mono text-xs break-all select-all bg-background/80 px-2 py-1 rounded border">
              {issuedWebhookSecret}
            </code>
            <div className="flex items-center gap-1.5">
              <CopyButton value={issuedWebhookSecret} />
              <Button variant="ghost" size="sm" onClick={() => setIssuedWebhookSecret(null)}>
                {t('common.close')}
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}

      <Tabs defaultValue="apiKeys">
        <TabsList>
          <TabsTrigger value="apiKeys">{t('developer.tabs.apiKeys')}</TabsTrigger>
          <TabsTrigger value="mcp">{t('developer.tabs.mcp')}</TabsTrigger>
          <TabsTrigger value="oauth">{t('developer.tabs.oauth')}</TabsTrigger>
          <TabsTrigger value="webhooks">{t('developer.tabs.webhooks')}</TabsTrigger>
        </TabsList>

        {/* API Keys */}
        <TabsContent value="apiKeys">
          <Card>
            <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0">
              <div>
                <CardTitle>{t('developer.apiKeysTitle')}</CardTitle>
                <CardDescription>{t('developer.apiKeysSubtitle')}</CardDescription>
              </div>
              <Button size="sm" onClick={() => setKeyOpen(true)} disabled={!organizationId}>
                <Plus className="size-3.5" />
                <span>{t('developer.createKey')}</span>
              </Button>
            </CardHeader>
            <CardContent>
              {(keysQuery.data?.length ?? 0) === 0 ? (
                <EmptyState icon={KeyRound} title={t('developer.noApiKeys')} />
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
                      <TableRow key={k.id}>
                        <TableCell className="font-medium">{k.name ?? k.id}</TableCell>
                        <TableCell className="font-mono text-xs">{k.start ?? k.prefix ?? 'oai_'}…</TableCell>
                        <TableCell>
                          <div className="flex flex-wrap gap-1 max-w-64">
                            {k.scopes.slice(0, 3).map((s) => (
                              <Badge key={s} variant="outline" className="text-[10px] font-mono">
                                {s}
                              </Badge>
                            ))}
                            {k.scopes.length > 3 && (
                              <Badge variant="secondary" className="text-[10px]">
                                +{k.scopes.length - 3}
                              </Badge>
                            )}
                          </div>
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {formatNumber(k.requestsInWindow ?? 0, locale)}
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground tabular-nums">
                          {k.lastRequest
                            ? `${formatDate(new Date(k.lastRequest), locale, timezone, { month: 'short', day: 'numeric' })} ${formatTime(new Date(k.lastRequest), locale, timezone)}`
                            : t('developer.keyNeverUsed')}
                        </TableCell>
                        <TableCell>
                          <Badge variant={k.enabled ? 'success' : 'secondary'}>
                            {k.enabled ? t('common.active') : t('developer.keyRevoked')}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-right">
                          {k.enabled && (
                            <Button
                              variant="ghost"
                              size="sm"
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
          <Card>
            <CardHeader>
              <CardTitle>{t('developer.mcpTitle')}</CardTitle>
              <CardDescription>{t('developer.mcpSubtitle')}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="rounded-md border bg-muted/40 p-3 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-[11px] font-medium text-muted-foreground">{t('developer.mcpEndpointLabel')}</p>
                  <code className="font-mono text-sm">{mcpUrl}</code>
                </div>
                <CopyButton value={mcpUrl} />
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <Label>{t('developer.mcpConfigSnippet')}</Label>
                  <CopyButton value={mcpSnippet} />
                </div>
                <pre className="rounded-md border bg-muted/40 p-3.5 font-mono text-xs overflow-x-auto">
                  {mcpSnippet}
                </pre>
              </div>

              <div className="space-y-1">
                <p className="text-xs font-medium">{t('developer.mcpToolsOverview')}</p>
                <p className="text-xs text-muted-foreground leading-relaxed">{t('developer.mcpToolsList')}</p>
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        {/* OAuth 2.1 */}
        <TabsContent value="oauth" className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle>{t('developer.oauthGrants')}</CardTitle>
              <CardDescription>{t('developer.oauthSubtitle')}</CardDescription>
            </CardHeader>
            <CardContent>
              {(oauthGrantsQuery.data?.length ?? 0) === 0 ? (
                <p className="text-xs text-muted-foreground py-4">{t('developer.noOauthGrants')}</p>
              ) : (
                <div className="divide-y rounded-md border">
                  {oauthGrantsQuery.data!.map((grant) => (
                    <div key={grant.id} className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 text-xs">
                      <div className="space-y-1 min-w-0">
                        <p className="font-medium">{grant.clientName ?? grant.clientId}</p>
                        <div className="flex flex-wrap gap-1">
                          {grant.scopes.map((s) => (
                            <Badge key={s} variant="outline" className="font-mono text-[10px]">
                              {s}
                            </Badge>
                          ))}
                        </div>
                      </div>
                      <Button
                        variant="outline"
                        size="sm"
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
              <CardTitle>{t('developer.oauthClients')}</CardTitle>
            </CardHeader>
            <CardContent>
              {(oauthClientsQuery.data?.length ?? 0) === 0 ? (
                <p className="text-xs text-muted-foreground py-4">{t('developer.noOauthClients')}</p>
              ) : (
                <div className="divide-y rounded-md border">
                  {oauthClientsQuery.data!.map((c) => (
                    <div key={c.id} className="flex items-center justify-between gap-2 px-3.5 py-2.5 text-xs">
                      <div>
                        <p className="font-medium">{c.name ?? c.id}</p>
                        <p className="font-mono text-[11px] text-muted-foreground">{c.id}</p>
                      </div>
                      <Badge variant={c.disabled ? 'secondary' : 'success'}>
                        {c.disabled ? t('common.disabled') : t('common.active')}
                      </Badge>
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
            <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0">
              <div>
                <CardTitle>{t('developer.webhooksTitle')}</CardTitle>
                <CardDescription>{t('developer.webhooksSubtitle')}</CardDescription>
              </div>
              <Button size="sm" onClick={() => setSubOpen(true)} disabled={!organizationId}>
                <Plus className="size-3.5" />
                <span>{t('developer.createSubscription')}</span>
              </Button>
            </CardHeader>
            <CardContent className="space-y-4">
              {(subsQuery.data?.items.length ?? 0) === 0 ? (
                <EmptyState icon={Webhook} title={t('developer.noSubscriptions')} />
              ) : (
                <div className="divide-y rounded-md border">
                  {subsQuery.data!.items.map((sub) => (
                    <div key={sub.id} className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-3 text-xs">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex items-center gap-2">
                          <code className="font-mono truncate">{sub.targetUrl}</code>
                          <Badge variant={sub.revokedAt ? 'secondary' : 'success'}>
                            {sub.revokedAt ? t('developer.keyRevoked') : t('common.active')}
                          </Badge>
                        </div>
                        <div className="flex flex-wrap gap-1">
                          {sub.eventTypes.map((et) => (
                            <Badge key={et} variant="outline" className="font-mono text-[10px]">
                              {et}
                            </Badge>
                          ))}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <Button variant="outline" size="sm" onClick={() => setSelectedSubId(sub.id)}>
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
                  ))}
                </div>
              )}

              {selectedSubId && (
                <div className="space-y-2 pt-2">
                  <p className="text-xs font-medium">{t('developer.deliveries')}</p>
                  {(deliveriesQuery.data?.items.length ?? 0) === 0 ? (
                    <p className="text-xs text-muted-foreground">{t('developer.noDeliveries')}</p>
                  ) : (
                    <div className="divide-y rounded-md border">
                      {deliveriesQuery.data!.items.map((d) => (
                        <div key={d.id} className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
                          <div className="flex items-center gap-2">
                            <Badge variant={d.status === 'delivered' ? 'success' : d.status === 'failed' ? 'destructive' : 'secondary'}>
                              {d.status}
                            </Badge>
                            {d.responseStatus && <span className="font-mono">{t('developer.httpStatus', { code: d.responseStatus })}</span>}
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
            <CardHeader>
              <CardTitle>{t('developer.recentEvents')}</CardTitle>
            </CardHeader>
            <CardContent>
              {(eventsQuery.data?.items.length ?? 0) === 0 ? (
                <p className="text-xs text-muted-foreground">{t('developer.noEvents')}</p>
              ) : (
                <div className="divide-y rounded-md border">
                  {eventsQuery.data!.items.map((ev) => (
                    <div key={ev.id} className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
                      <Badge variant="outline" className="font-mono text-[11px]">
                        {ev.eventType}
                      </Badge>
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

      {/* Create API Key Dialog */}
      <Dialog open={keyOpen} onOpenChange={setKeyOpen}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>{t('developer.createKey')}</DialogTitle>
            <DialogDescription>{t('developer.apiKeysSubtitle')}</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreateKey} className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-3">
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
              </div>
            </div>

            <div className="space-y-2">
              <Label>{t('developer.keyScopes')}</Label>
              <div className="grid sm:grid-cols-2 gap-1.5 max-h-48 overflow-y-auto rounded-md border p-2.5">
                {scopeSchema.options.map((scope) => (
                  <label key={scope} className="flex items-center gap-2 text-xs cursor-pointer py-0.5">
                    <Checkbox
                      checked={keyScopes.includes(scope)}
                      onCheckedChange={(checked) =>
                        setKeyScopes((prev) => (checked ? [...prev, scope] : prev.filter((s) => s !== scope)))
                      }
                    />
                    <span className="font-mono text-[11px]">{scope}</span>
                  </label>
                ))}
              </div>
            </div>

            {(inboxesQuery.data?.length ?? 0) > 0 && (
              <div className="space-y-2">
                <Label>{t('developer.keyInboxScope')}</Label>
                <div className="flex flex-wrap gap-2">
                  {inboxesQuery.data!.map((inbox) => (
                    <label
                      key={inbox.id}
                      className="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs cursor-pointer"
                    >
                      <Checkbox
                        checked={keyInboxIds.includes(inbox.id)}
                        onCheckedChange={(checked) =>
                          setKeyInboxIds((prev) =>
                            checked ? [...prev, inbox.id] : prev.filter((id) => id !== inbox.id),
                          )
                        }
                      />
                      <span className="font-mono text-[11px]">{inbox.email}</span>
                    </label>
                  ))}
                </div>
              </div>
            )}

            <DialogFooter>
              <Button variant="outline" onClick={() => setKeyOpen(false)}>
                {t('common.cancel')}
              </Button>
              <Button type="submit" disabled={busy || keyScopes.length === 0}>
                {busy ? t('common.creating') : t('common.create')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Create Webhook Subscription Dialog */}
      <Dialog open={subOpen} onOpenChange={setSubOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('developer.createSubscription')}</DialogTitle>
            <DialogDescription>{t('developer.webhooksSubtitle')}</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreateSub} className="space-y-4">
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
              <Input
                id="sub-days"
                type="number"
                min={1}
                max={365}
                value={subDays}
                onChange={(e) => setSubDays(e.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label>{t('developer.eventTypes')}</Label>
              <div className="grid grid-cols-2 gap-1.5 rounded-md border p-2.5">
                {CORE_EVENT_TYPES.map((et) => (
                  <label key={et} className="flex items-center gap-2 text-xs cursor-pointer">
                    <Checkbox
                      checked={subEvents.includes(et)}
                      onCheckedChange={(checked) =>
                        setSubEvents((prev) => (checked ? [...prev, et] : prev.filter((item) => item !== et)))
                      }
                    />
                    <span className="font-mono text-[11px]">{et}</span>
                  </label>
                ))}
              </div>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setSubOpen(false)}>
                {t('common.cancel')}
              </Button>
              <Button type="submit" disabled={busy || subEvents.length === 0}>
                {busy ? t('common.creating') : t('common.create')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  )
}
