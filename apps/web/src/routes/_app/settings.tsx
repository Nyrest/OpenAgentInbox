import { formatNumber, SUPPORTED_LOCALES, type Locale } from '@openagentinbox/i18n'
import type { Theme } from '@openagentinbox/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute, Link } from '@tanstack/react-router'
import { BookOpen, KeyRound, Lock, RefreshCw, ShieldCheck, Sparkles, Trash2, UserPlus } from 'lucide-react'
import { useEffect, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { PageHeader } from '@/components/page-header'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Separator } from '@/components/ui/separator'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useToast } from '@/components/ui/toast'
import { authClient } from '@/lib/auth-client'
import { usePreferences } from '@/lib/preferences'
import { useWorkspace } from '@/lib/workspace'
import { getAuthCapabilities } from '@/server/auth.functions'
import {
  createOrganizationInvitation,
  listOrganizationInvitations,
  listOrganizationMembers,
  removeOrganizationMember,
  revokeOrganizationInvitation,
  updateOrganization,
  updateOrganizationMember,
} from '@/server/org.functions'
import {
  getSearchIndexStatus,
  listAIProviders,
  reindexMail,
  removeAIProvider,
  saveAIProvider,
  testAIProvider,
} from '@/server/search.functions'

export const Route = createFileRoute('/_app/settings')({
  loader: () => getAuthCapabilities(),
  component: SettingsPage,
})

const COMMON_TIMEZONES = [
  'UTC',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'Europe/London',
  'Europe/Berlin',
  'Europe/Madrid',
  'Asia/Shanghai',
  'Asia/Taipei',
  'Asia/Tokyo',
  'Asia/Singapore',
  'Australia/Sydney',
] as const

function SettingsPage() {
  const { t } = useTranslation()
  const { notify } = useToast()
  const capabilities = Route.useLoaderData()
  const { locale, theme, timezone, setLocale, setTheme, setTimezone } = usePreferences()
  const { organizationId, activeOrganization, refreshOrganizations, isPlatformAdmin } = useWorkspace()
  const queryClient = useQueryClient()

  // Workspace form
  const [wsName, setWsName] = useState(activeOrganization?.name ?? '')
  const [wsSlug, setWsSlug] = useState(activeOrganization?.slug ?? '')
  const [inviteEmail, setInviteEmail] = useState('')
  const [inviteRole, setInviteRole] = useState<'admin' | 'member' | 'viewer'>('member')
  const [busy, setBusy] = useState(false)

  // AI Search forms
  const [embEndpoint, setEmbEndpoint] = useState('https://api.openai.com/v1/embeddings')
  const [embModel, setEmbModel] = useState('text-embedding-3-small')
  const [embDims, setEmbDims] = useState('1536')
  const [embKey, setEmbKey] = useState('')

  const [rerankDriver, setRerankDriver] = useState<'cohere' | 'jina' | 'openai-compatible'>('cohere')
  const [rerankEndpoint, setRerankEndpoint] = useState('')
  const [rerankModel, setRerankModel] = useState('')
  const [rerankKey, setRerankKey] = useState('')

  useEffect(() => {
    setWsName(activeOrganization?.name ?? '')
    setWsSlug(activeOrganization?.slug ?? '')
  }, [activeOrganization])

  const membersQuery = useQuery({
    queryKey: ['org-members', organizationId],
    enabled: Boolean(organizationId),
    queryFn: () => listOrganizationMembers({ data: { organizationId: organizationId! } }),
  })
  const invitationsQuery = useQuery({
    queryKey: ['org-invitations', organizationId],
    enabled: Boolean(organizationId),
    queryFn: () => listOrganizationInvitations({ data: { organizationId: organizationId! } }),
  })
  const aiProvidersQuery = useQuery({
    queryKey: ['ai-providers'],
    enabled: isPlatformAdmin,
    queryFn: () => listAIProviders(),
  })
  const indexStatusQuery = useQuery({
    queryKey: ['search-index-status'],
    enabled: isPlatformAdmin,
    queryFn: () => getSearchIndexStatus(),
  })

  const embeddingCfg = aiProvidersQuery.data?.find((p) => p.kind === 'embedding')
  const rerankerCfg = aiProvidersQuery.data?.find((p) => p.kind === 'reranker')

  useEffect(() => {
    if (embeddingCfg) {
      setEmbEndpoint(embeddingCfg.endpoint)
      setEmbModel(embeddingCfg.model)
      if (embeddingCfg.dimensions) setEmbDims(String(embeddingCfg.dimensions))
    }
    if (rerankerCfg) {
      setRerankDriver(rerankerCfg.driver as 'cohere' | 'jina' | 'openai-compatible')
      setRerankEndpoint(rerankerCfg.endpoint)
      setRerankModel(rerankerCfg.model)
    }
  }, [embeddingCfg, rerankerCfg])

  async function saveWorkspace(event: FormEvent) {
    event.preventDefault()
    if (!organizationId) return
    setBusy(true)
    try {
      await updateOrganization({
        data: { organizationId, organization: { name: wsName.trim(), slug: wsSlug.trim().toLowerCase() } },
      })
      await refreshOrganizations()
      notify(t('common.savedSuccessfully'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  async function handleInvite(event: FormEvent) {
    event.preventDefault()
    if (!organizationId) return
    setBusy(true)
    try {
      await createOrganizationInvitation({
        data: { organizationId, invitation: { email: inviteEmail.trim(), role: inviteRole } },
      })
      setInviteEmail('')
      void queryClient.invalidateQueries({ queryKey: ['org-invitations', organizationId] })
      notify(t('common.savedSuccessfully'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  async function handleSaveEmbedding(event: FormEvent) {
    event.preventDefault()
    setBusy(true)
    try {
      await saveAIProvider({
        data: {
          kind: 'embedding',
          driver: 'openai-compatible',
          endpoint: embEndpoint.trim(),
          model: embModel.trim(),
          dimensions: Number(embDims) || 1536,
          ...(embKey.trim() ? { apiKey: embKey.trim() } : {}),
          enabled: true,
        },
      })
      setEmbKey('')
      void queryClient.invalidateQueries({ queryKey: ['ai-providers'] })
      void queryClient.invalidateQueries({ queryKey: ['search-index-status'] })
      notify(t('common.savedSuccessfully'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  async function handleSaveReranker(event: FormEvent) {
    event.preventDefault()
    setBusy(true)
    try {
      await saveAIProvider({
        data: {
          kind: 'reranker',
          driver: rerankDriver,
          endpoint: rerankEndpoint.trim(),
          model: rerankModel.trim(),
          ...(rerankKey.trim() ? { apiKey: rerankKey.trim() } : {}),
          enabled: true,
        },
      })
      setRerankKey('')
      void queryClient.invalidateQueries({ queryKey: ['ai-providers'] })
      notify(t('common.savedSuccessfully'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mx-auto max-w-5xl px-4 sm:px-6 py-6 space-y-6" data-route="settings">
      <PageHeader title={t('settings.title')} description={t('settings.subtitle')} />

      <Tabs defaultValue="preferences">
        <TabsList>
          <TabsTrigger value="preferences">{t('settings.tabs.preferences')}</TabsTrigger>
          <TabsTrigger value="workspace">{t('settings.tabs.workspace')}</TabsTrigger>
          {isPlatformAdmin && <TabsTrigger value="ai">{t('settings.tabs.aiSearch')}</TabsTrigger>}
          <TabsTrigger value="security">{t('settings.tabs.security')}</TabsTrigger>
        </TabsList>

        {/* Appearance, Language & Timezone */}
        <TabsContent value="preferences" className="space-y-5">
          <Card>
            <CardHeader>
              <CardTitle>{t('settings.preferencesTitle')}</CardTitle>
              <CardDescription>{t('settings.preferencesSubtitle')}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-5 max-w-md">
              <div className="space-y-1.5">
                <Label>{t('settings.languageLabel')}</Label>
                <Select value={locale} onValueChange={(v) => setLocale(v as Locale)}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {SUPPORTED_LOCALES.map((code) => (
                      <SelectItem key={code} value={code}>
                        {t(`locales.${code}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-[11px] text-muted-foreground">{t('settings.languageHint')}</p>
              </div>

              <div className="space-y-1.5">
                <Label>{t('settings.themeLabel')}</Label>
                <div className="grid grid-cols-3 gap-2">
                  {(['system', 'light', 'dark'] as Theme[]).map((mode) => (
                    <Button
                      key={mode}
                      variant={theme === mode ? 'default' : 'outline'}
                      size="sm"
                      onClick={() => setTheme(mode)}
                    >
                      {t(`theme.${mode}`)}
                    </Button>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5">
                <Label>{t('settings.timezoneLabel')}</Label>
                <Select value={timezone} onValueChange={(v) => setTimezone(v)}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {[...new Set([timezone, ...COMMON_TIMEZONES])].map((tz) => (
                      <SelectItem key={tz} value={tz}>
                        {tz}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-[11px] text-muted-foreground">{t('settings.timezoneHint')}</p>
              </div>
            </CardContent>
          </Card>

          {isPlatformAdmin && (
            <Card>
              <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0">
                <div>
                  <CardTitle>{t('settings.setupWizardCardTitle')}</CardTitle>
                  <CardDescription>{t('settings.setupWizardCardHint')}</CardDescription>
                </div>
                <Button variant="outline" size="sm" asChild>
                  <Link to="/setup">
                    <BookOpen className="size-3.5" />
                    <span>{t('settings.reopenSetup')}</span>
                  </Link>
                </Button>
              </CardHeader>
            </Card>
          )}
        </TabsContent>

        {/* Workspace & Team */}
        <TabsContent value="workspace" className="space-y-5">
          <Card>
            <CardHeader>
              <CardTitle>{t('settings.workspaceDetails')}</CardTitle>
            </CardHeader>
            <CardContent>
              <form onSubmit={saveWorkspace} className="space-y-4 max-w-md">
                <div className="space-y-1.5">
                  <Label htmlFor="ws-name">{t('settings.workspaceName')}</Label>
                  <Input id="ws-name" value={wsName} onChange={(e) => setWsName(e.target.value)} required />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="ws-slug">{t('settings.workspaceSlug')}</Label>
                  <Input id="ws-slug" value={wsSlug} onChange={(e) => setWsSlug(e.target.value)} required />
                </div>
                <Button type="submit" size="sm" disabled={busy || !organizationId}>
                  {busy ? t('common.saving') : t('common.save')}
                </Button>
              </form>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>{t('settings.membersTitle')}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <form onSubmit={handleInvite} className="flex flex-col sm:flex-row gap-2">
                <Input
                  type="email"
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  placeholder={t('settings.inviteEmail')}
                  className="flex-1"
                  required
                />
                <Select value={inviteRole} onValueChange={(v) => setInviteRole(v as typeof inviteRole)}>
                  <SelectTrigger className="w-36">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="admin">{t('settings.roles.admin')}</SelectItem>
                    <SelectItem value="member">{t('settings.roles.member')}</SelectItem>
                    <SelectItem value="viewer">{t('settings.roles.viewer')}</SelectItem>
                  </SelectContent>
                </Select>
                <Button type="submit" size="sm" disabled={busy}>
                  <UserPlus className="size-3.5" />
                  <span>{t('settings.inviteMember')}</span>
                </Button>
              </form>

              <div className="divide-y rounded-md border">
                {(membersQuery.data ?? []).map((m) => (
                  <div key={m.id} className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs">
                    <div className="min-w-0">
                      <p className="font-medium truncate">{m.name}</p>
                      <p className="font-mono text-[11px] text-muted-foreground truncate">{m.userId}</p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <Select
                        value={m.role}
                        onValueChange={async (role) => {
                          if (!organizationId) return
                          try {
                            await updateOrganizationMember({
                              data: {
                                organizationId,
                                memberId: m.id,
                                role: role as 'owner' | 'admin' | 'member' | 'viewer',
                              },
                            })
                            void queryClient.invalidateQueries({ queryKey: ['org-members', organizationId] })
                            notify(t('common.savedSuccessfully'), 'success')
                          } catch (err) {
                            notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
                          }
                        }}
                      >
                        <SelectTrigger className="h-7 w-28 text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="owner">{t('settings.roles.owner')}</SelectItem>
                          <SelectItem value="admin">{t('settings.roles.admin')}</SelectItem>
                          <SelectItem value="member">{t('settings.roles.member')}</SelectItem>
                          <SelectItem value="viewer">{t('settings.roles.viewer')}</SelectItem>
                        </SelectContent>
                      </Select>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        onClick={async () => {
                          if (!organizationId) return
                          try {
                            await removeOrganizationMember({ data: { organizationId, memberId: m.id } })
                            void queryClient.invalidateQueries({ queryKey: ['org-members', organizationId] })
                          } catch (err) {
                            notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
                          }
                        }}
                      >
                        <Trash2 className="size-3.5 text-destructive" />
                      </Button>
                    </div>
                  </div>
                ))}
              </div>

              {(invitationsQuery.data?.length ?? 0) > 0 && (
                <div className="space-y-2 pt-2">
                  <p className="text-xs font-medium text-muted-foreground">{t('settings.pendingInvitations')}</p>
                  <div className="divide-y rounded-md border">
                    {invitationsQuery.data!.map((inv) => (
                      <div key={inv.id} className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
                        <div>
                          <span className="font-medium">{inv.email}</span>{' '}
                          <Badge variant="outline" className="ml-1 text-[10px]">
                            {inv.role}
                          </Badge>
                        </div>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={async () => {
                            if (!organizationId) return
                            await revokeOrganizationInvitation({ data: { organizationId, invitationId: inv.id } })
                            void queryClient.invalidateQueries({ queryKey: ['org-invitations', organizationId] })
                          }}
                        >
                          {t('common.revoke')}
                        </Button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* AI Search (Admin Only) */}
        {isPlatformAdmin && (
          <TabsContent value="ai" className="space-y-5">
            <Alert>
              <Sparkles className="size-4" />
              <AlertDescription>{t('settings.aiOptionalNote')}</AlertDescription>
            </Alert>

            {/* Index Status */}
            {indexStatusQuery.data && (
              <Card>
                <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0">
                  <div>
                    <CardTitle>{t('settings.indexStatusTitle')}</CardTitle>
                    <CardDescription>
                      {t('settings.indexedMessages', {
                        indexed: formatNumber(indexStatusQuery.data.indexed, locale),
                        total: formatNumber(indexStatusQuery.data.total, locale),
                      })}
                    </CardDescription>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy || !indexStatusQuery.data.embeddingConfigured}
                    onClick={async () => {
                      setBusy(true)
                      try {
                        await reindexMail()
                        notify(t('settings.reindexQueued'), 'success')
                        void queryClient.invalidateQueries({ queryKey: ['search-index-status'] })
                      } catch (err) {
                        notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
                      } finally {
                        setBusy(false)
                      }
                    }}
                  >
                    <RefreshCw className="size-3.5" />
                    <span>{t('settings.reindexNow')}</span>
                  </Button>
                </CardHeader>
              </Card>
            )}

            {/* Embedding Model */}
            <Card>
              <CardHeader className="flex-row items-center justify-between space-y-0">
                <div>
                  <CardTitle>{t('settings.embeddingTitle')}</CardTitle>
                  <CardDescription>{t('settings.aiSearchSubtitle')}</CardDescription>
                </div>
                {embeddingCfg?.envDetected && (
                  <Badge variant="secondary" className="gap-1">
                    <Lock className="size-3" />
                    <span>{t('common.lockedByEnv')}</span>
                  </Badge>
                )}
              </CardHeader>
              <CardContent>
                <form onSubmit={handleSaveEmbedding} className="space-y-3.5 max-w-lg">
                  <div className="space-y-1.5">
                    <Label>{t('settings.aiEndpoint')}</Label>
                    <Input
                      type="url"
                      value={embEndpoint}
                      onChange={(e) => setEmbEndpoint(e.target.value)}
                      disabled={embeddingCfg?.lockedFields.includes('endpoint')}
                      required
                    />
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label>{t('settings.aiModel')}</Label>
                      <Input
                        value={embModel}
                        onChange={(e) => setEmbModel(e.target.value)}
                        disabled={embeddingCfg?.lockedFields.includes('model')}
                        required
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label>{t('settings.aiDimensions')}</Label>
                      <Input
                        type="number"
                        min={1}
                        max={4096}
                        value={embDims}
                        onChange={(e) => setEmbDims(e.target.value)}
                        disabled={embeddingCfg?.lockedFields.includes('dimensions')}
                        required
                      />
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <Label>{t('settings.aiApiKey')}</Label>
                    <Input
                      type="password"
                      value={embKey}
                      onChange={(e) => setEmbKey(e.target.value)}
                      placeholder={embeddingCfg?.hasApiKey ? t('common.leaveBlankToKeep') : undefined}
                      disabled={embeddingCfg?.lockedFields.includes('apiKey')}
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true)
                        try {
                          const res = await testAIProvider({
                            data: {
                              kind: 'embedding',
                              driver: 'openai-compatible',
                              endpoint: embEndpoint.trim(),
                              model: embModel.trim(),
                              dimensions: Number(embDims) || 1536,
                              ...(embKey.trim() ? { apiKey: embKey.trim() } : {}),
                            },
                          })
                          notify(
                            res.status === 'passed' ? t('providers.testPassed') : t('providers.testFailed'),
                            res.status === 'passed' ? 'success' : 'error',
                          )
                        } catch {
                          notify(t('providers.testFailed'), 'error')
                        } finally {
                          setBusy(false)
                        }
                      }}
                    >
                      {t('settings.testModel')}
                    </Button>
                    <Button type="submit" size="sm" disabled={busy}>
                      {t('settings.saveModel')}
                    </Button>
                    {embeddingCfg && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={async () => {
                          await removeAIProvider({ data: { configId: embeddingCfg.id } })
                          void queryClient.invalidateQueries({ queryKey: ['ai-providers'] })
                          notify(t('common.deletedSuccessfully'), 'success')
                        }}
                      >
                        {t('settings.removeModel')}
                      </Button>
                    )}
                  </div>
                </form>
              </CardContent>
            </Card>

            {/* Reranker Model */}
            <Card>
              <CardHeader>
                <CardTitle>{t('settings.rerankerTitle')}</CardTitle>
              </CardHeader>
              <CardContent>
                <form onSubmit={handleSaveReranker} className="space-y-3.5 max-w-lg">
                  <div className="space-y-1.5">
                    <Label>{t('settings.aiDriver')}</Label>
                    <Select value={rerankDriver} onValueChange={(v) => setRerankDriver(v as typeof rerankDriver)}>
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="cohere">Cohere</SelectItem>
                        <SelectItem value="jina">Jina</SelectItem>
                        <SelectItem value="openai-compatible">OpenAI-compatible</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <Label>{t('settings.aiEndpoint')}</Label>
                    <Input
                      type="url"
                      value={rerankEndpoint}
                      onChange={(e) => setRerankEndpoint(e.target.value)}
                      placeholder="https://api.cohere.com/v2/rerank"
                      required
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label>{t('settings.aiModel')}</Label>
                    <Input
                      value={rerankModel}
                      onChange={(e) => setRerankModel(e.target.value)}
                      placeholder="rerank-v3.5"
                      required
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label>{t('settings.aiApiKey')}</Label>
                    <Input
                      type="password"
                      value={rerankKey}
                      onChange={(e) => setRerankKey(e.target.value)}
                      placeholder={rerankerCfg?.hasApiKey ? t('common.leaveBlankToKeep') : undefined}
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <Button type="submit" size="sm" disabled={busy}>
                      {t('settings.saveModel')}
                    </Button>
                    {rerankerCfg && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={async () => {
                          await removeAIProvider({ data: { configId: rerankerCfg.id } })
                          void queryClient.invalidateQueries({ queryKey: ['ai-providers'] })
                          notify(t('common.deletedSuccessfully'), 'success')
                        }}
                      >
                        {t('settings.removeModel')}
                      </Button>
                    )}
                  </div>
                </form>
              </CardContent>
            </Card>
          </TabsContent>
        )}

        {/* Security */}
        <TabsContent value="security">
          <Card>
            <CardHeader>
              <CardTitle>{t('settings.securityTitle')}</CardTitle>
              <CardDescription>{t('settings.securitySubtitle')}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <Alert>
                <ShieldCheck className="size-4" />
                <AlertDescription>{t('settings.securityEnvNote')}</AlertDescription>
              </Alert>

              <Separator />

              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-sm font-medium">{t('settings.managePasskeys')}</p>
                  <p className="text-xs text-muted-foreground">
                    {capabilities.passkeyEnabled ? t('common.enabled') : t('settings.passkeyUnavailable')}
                  </p>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!capabilities.passkeyEnabled}
                  onClick={async () => {
                    const res = await authClient.passkey.addPasskey()
                    if (res?.error) notify(res.error.message || t('common.unexpectedError'), 'error')
                    else notify(t('settings.passkeyAdded'), 'success')
                  }}
                >
                  <KeyRound className="size-3.5" />
                  <span>{t('settings.addPasskey')}</span>
                </Button>
              </div>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  )
}
