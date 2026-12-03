import { formatNumber, SUPPORTED_LOCALES, type Locale } from '@openagentinbox/i18n'
import type { Theme } from '@openagentinbox/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute, Link } from '@tanstack/react-router'
import {
  BookOpen,
  Building2,
  Check,
  Database,
  Fingerprint,
  Globe,
  KeyRound,
  Languages,
  Lock,
  Mail,
  Monitor,
  Moon,
  Palette,
  RefreshCw,
  Settings,
  ShieldCheck,
  Sparkles,
  Sun,
  Trash2,
  UserPlus,
  Users,
} from 'lucide-react'
import { useEffect, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { LetterAvatar, ProviderBrandIcon, StatusPulse, TintedIcon } from '@/components/brand-icons'
import { PageHeader } from '@/components/page-header'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useToast } from '@/components/ui/toast'
import { authClient } from '@/lib/auth-client'
import { usePreferences } from '@/lib/preferences'
import { systemSettingsQuery } from '@/lib/system-settings'
import { cn } from '@/lib/utils'
import { useWorkspace } from '@/lib/workspace'
import { getAuthCapabilities } from '@/server/auth.functions'
import {
  createOrganizationInvitation,
  listOrganizationInvitations,
  listOrganizationMembers,
  removeOrganizationMember,
  revokeOrganizationInvitation,
  sendOrganizationInvitation,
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
import { updateSystemSettings } from '@/server/system-settings.functions'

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

const LOCALE_GLYPHS: Record<Locale, string> = {
  en: 'EN',
  'zh-CN': '简',
  'zh-TW': '繁',
  ja: '日',
  es: 'ES',
}

function SettingsPage() {
  const { t } = useTranslation()
  const { notify } = useToast()
  const capabilities = Route.useLoaderData()
  const { locale, theme, timezone, setLocale, setTheme, setTimezone } = usePreferences()
  const { organizationId, activeOrganization, refreshOrganizations, isPlatformAdmin, enhancedAvatar } = useWorkspace()
  const queryClient = useQueryClient()
  const setEnhancedAvatar = useMutation({
    mutationFn: (enabled: boolean) => updateSystemSettings({ data: { enhancedAvatar: enabled } }),
    onSuccess: async (settings) => {
      await queryClient.cancelQueries({ queryKey: systemSettingsQuery.queryKey })
      queryClient.setQueryData(systemSettingsQuery.queryKey, settings)
      notify(t('common.savedSuccessfully'), 'success')
    },
    onError: () => notify(t('common.unexpectedError'), 'error'),
  })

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
  const pendingInvitations = invitationsQuery.data?.filter((inv) => inv.status === 'pending' && inv.expiresAt > new Date()) ?? []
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
      const result = await createOrganizationInvitation({
        data: { organizationId, invitation: { email: inviteEmail.trim(), role: inviteRole } },
      })
      setInviteEmail('')
      void queryClient.invalidateQueries({ queryKey: ['org-invitations', organizationId] })
      reportInvitationDelivery(result.delivery)
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  function reportInvitationDelivery(delivery: 'sent' | 'failed' | 'unavailable') {
    if (delivery === 'sent') notify(t('invitation.sent'), 'success')
    else notify(t(delivery === 'unavailable' ? 'invitation.sendingUnavailable' : 'invitation.sendFailed'), 'error')
  }

  async function handleInvitationResend(invitationId: string) {
    if (!organizationId) return
    setBusy(true)
    try {
      const result = await sendOrganizationInvitation({ data: { organizationId, invitationId } })
      reportInvitationDelivery(result.delivery)
    } catch {
      notify(t('invitation.sendFailed'), 'error')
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

  const indexPct =
    indexStatusQuery.data && indexStatusQuery.data.total > 0
      ? Math.round((indexStatusQuery.data.indexed / indexStatusQuery.data.total) * 100)
      : 0

  return (
    <div className="workspace-page max-w-5xl animate-page-in" data-route="settings">
      <PageHeader icon={Settings} title={t('settings.title')} description={t('settings.subtitle')} />

      <Tabs defaultValue="preferences">
        <TabsList>
          <TabsTrigger value="preferences" className="gap-1.5">
            <Palette className="size-3.5" />
            <span>{t('settings.tabs.preferences')}</span>
          </TabsTrigger>
          <TabsTrigger value="workspace" className="gap-1.5">
            <Building2 className="size-3.5" />
            <span>{t('settings.tabs.workspace')}</span>
          </TabsTrigger>
          {isPlatformAdmin && (
            <TabsTrigger value="ai" className="gap-1.5">
              <Sparkles className="size-3.5" />
              <span>{t('settings.tabs.aiSearch')}</span>
            </TabsTrigger>
          )}
          <TabsTrigger value="security" className="gap-1.5">
            <ShieldCheck className="size-3.5" />
            <span>{t('settings.tabs.security')}</span>
          </TabsTrigger>
          {isPlatformAdmin && (
            <TabsTrigger value="system" className="gap-1.5">
              <Settings className="size-3.5" />
              <span>{t('settings.tabs.system')}</span>
            </TabsTrigger>
          )}
        </TabsList>

        {isPlatformAdmin && (
          <TabsContent value="system">
            <Card>
              <CardContent className="flex items-start gap-3 py-5">
                <Checkbox
                  id="enhanced-avatar"
                  aria-describedby="enhanced-avatar-description"
                  checked={enhancedAvatar}
                  disabled={setEnhancedAvatar.isPending}
                  onCheckedChange={(checked) => setEnhancedAvatar.mutate(checked === true)}
                  className="mt-0.5"
                />
                <div className="space-y-1">
                  <Label htmlFor="enhanced-avatar">{t('settings.enhancedAvatar')}</Label>
                  <p id="enhanced-avatar-description" className="text-sm text-muted-foreground">
                    {t('settings.enhancedAvatarDescription')}
                  </p>
                </div>
              </CardContent>
            </Card>
          </TabsContent>
        )}

        {/* Appearance, Language & Timezone */}
        <TabsContent value="preferences" className="space-y-5">
          <Card>
            <CardHeader className="pb-4 border-b">
              <div className="flex items-start gap-3">
                <TintedIcon icon={Palette} tone="neutral" />
                <div>
                  <CardTitle>{t('settings.preferencesTitle')}</CardTitle>
                  <CardDescription>{t('settings.preferencesSubtitle')}</CardDescription>
                </div>
              </div>
            </CardHeader>
            <CardContent className="pt-5 space-y-6">
              {/* Visual Theme Preview Cards */}
              <div className="space-y-2.5">
                <Label>{t('settings.themeLabel')}</Label>
                <div className="grid gap-3 sm:grid-cols-3">
                  {(['light', 'dark', 'system'] as Theme[]).map((mode) => {
                    const active = theme === mode
                    const ModeIcon = mode === 'light' ? Sun : mode === 'dark' ? Moon : Monitor
                    return (
                      <button
                        key={mode}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setTheme(mode)}
                        className={cn(
                          'group relative flex flex-col rounded-lg border p-3 text-left transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                          active ? 'border-primary/50 bg-accent/60' : 'bg-card hover:bg-muted',
                        )}
                      >
                        {/* Mini UI Preview */}
                        <div aria-hidden="true" className="mb-3 h-20 w-full overflow-hidden rounded-lg border">
                          {mode === 'system' ? (
                            <div className="grid h-full w-full grid-cols-2">
                              <ThemePreview scheme="light" />
                              <ThemePreview scheme="dark" />
                            </div>
                          ) : (
                            <ThemePreview scheme={mode} />
                          )}
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <ModeIcon className={cn('size-3.5', active ? 'text-primary' : 'text-muted-foreground')} />
                            <span className="text-xs font-medium">{t(`theme.${mode}`)}</span>
                          </div>
                          {active && (
                            <span className="inline-flex size-5 items-center justify-center rounded-full bg-primary text-primary-foreground">
                              <Check className="size-3" />
                            </span>
                          )}
                        </div>
                      </button>
                    )
                  })}
                </div>
              </div>

              {/* Clickable Language Cards */}
              <div className="space-y-2.5">
                <div className="flex items-center gap-2">
                  <Languages className="size-3.5 text-muted-foreground" />
                  <Label>{t('settings.languageLabel')}</Label>
                </div>
                <div className="grid gap-2 sm:grid-cols-3 md:grid-cols-5">
                  {SUPPORTED_LOCALES.map((code) => {
                    const active = locale === code
                    return (
                      <button
                        key={code}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setLocale(code)}
                        className={cn(
                          'flex items-center gap-2.5 rounded-lg border px-3 py-2.5 text-left transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                          active
                            ? 'border-primary/50 bg-accent/60 text-foreground'
                            : 'bg-card hover:bg-muted text-muted-foreground hover:text-foreground',
                        )}
                      >
                        <span
                          aria-hidden="true"
                          className={cn(
                            'inline-flex size-7 items-center justify-center rounded-md text-2xs font-semibold shrink-0',
                            active ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground',
                          )}
                        >
                          {LOCALE_GLYPHS[code]}
                        </span>
                        <span className="text-xs font-medium leading-tight">{t(`locales.${code}`)}</span>
                      </button>
                    )
                  })}
                </div>
                <p className="text-2xs text-muted-foreground">{t('settings.languageHint')}</p>
              </div>

              {/* Timezone Selector */}
              <div className="space-y-1.5 max-w-md">
                <div className="flex items-center gap-2">
                  <Globe className="size-3.5 text-muted-foreground" />
                  <Label>{t('settings.timezoneLabel')}</Label>
                </div>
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
                <p className="text-2xs text-muted-foreground">{t('settings.timezoneHint')}</p>
              </div>
            </CardContent>
          </Card>

          {isPlatformAdmin && (
            <Card>
              <CardHeader className="flex-row flex-wrap items-center justify-between gap-3 space-y-0">
                <div className="flex items-start gap-3">
                  <TintedIcon icon={BookOpen} tone="primary" />
                  <div>
                    <CardTitle>{t('settings.setupWizardCardTitle')}</CardTitle>
                    <CardDescription>{t('settings.setupWizardCardHint')}</CardDescription>
                  </div>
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
            <CardHeader className="pb-4 border-b">
              <div className="flex items-center gap-3">
                <TintedIcon icon={Building2} tone="neutral" />
                <CardTitle>{t('settings.workspaceDetails')}</CardTitle>
              </div>
            </CardHeader>
            <CardContent className="pt-5">
              <form onSubmit={saveWorkspace} className="space-y-4 max-w-xl">
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="ws-name">{t('settings.workspaceName')}</Label>
                    <Input id="ws-name" value={wsName} onChange={(e) => setWsName(e.target.value)} required />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="ws-slug">{t('settings.workspaceSlug')}</Label>
                    <Input id="ws-slug" value={wsSlug} onChange={(e) => setWsSlug(e.target.value)} required />
                  </div>
                </div>
                <Button type="submit" size="sm" disabled={busy || !organizationId}>
                  {busy ? t('common.saving') : t('common.save')}
                </Button>
              </form>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-4 border-b">
              <div className="flex items-center gap-3">
                <TintedIcon icon={Users} tone="neutral" />
                <CardTitle>{t('settings.membersTitle')}</CardTitle>
              </div>
            </CardHeader>
            <CardContent className="pt-5 space-y-4">
              <form onSubmit={handleInvite} className="flex flex-col sm:flex-row gap-2 rounded-lg border bg-muted/50 p-2.5">
                <Input
                  type="email"
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  placeholder={t('settings.inviteEmail')}
                  aria-label={t('settings.inviteEmail')}
                  className="flex-1"
                  required
                />
                <Select value={inviteRole} onValueChange={(v) => setInviteRole(v as typeof inviteRole)}>
                  <SelectTrigger className="w-full sm:w-36">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="admin">{t('settings.roles.admin')}</SelectItem>
                    <SelectItem value="member">{t('settings.roles.member')}</SelectItem>
                    <SelectItem value="viewer">{t('settings.roles.viewer')}</SelectItem>
                  </SelectContent>
                </Select>
                <Button type="submit" size="sm" disabled={busy} className="shrink-0">
                  <UserPlus className="size-3.5" />
                  <span>{t('settings.inviteMember')}</span>
                </Button>
              </form>

              <div className="divide-y rounded-lg border overflow-hidden">
                {(membersQuery.data ?? []).map((m) => (
                  <div
                    key={m.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <LetterAvatar text={m.name} size="sm" />
                      <div className="min-w-0">
                        <p className="font-medium text-sm truncate">{m.name}</p>
                        <p className="font-mono text-2xs text-muted-foreground truncate">{m.userId}</p>
                      </div>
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
                        <SelectTrigger className="h-8 w-28 text-xs">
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
                        className="hover:bg-destructive-soft"
                        aria-label={t('common.delete')}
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

              {pendingInvitations.length > 0 && (
                <div className="space-y-2 pt-2">
                  <p className="eyebrow">{t('settings.pendingInvitations')}</p>
                  <div className="divide-y rounded-lg border overflow-hidden">
                    {pendingInvitations.map((inv) => (
                      <div key={inv.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <TintedIcon icon={Mail} tone="warning" size="sm" />
                          <span className="min-w-0 break-all font-medium">{inv.email}</span>
                          <Badge variant="secondary">
                            {inv.role === 'admin' || inv.role === 'member' || inv.role === 'viewer'
                              ? t(`settings.roles.${inv.role}`) : inv.role}
                          </Badge>
                        </div>
                        <div className="flex flex-wrap gap-1">
                          <Button variant="ghost" size="sm" disabled={busy} onClick={() => void handleInvitationResend(inv.id)}>
                            {t('invitation.sendEmail')}
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="text-destructive hover:text-destructive hover:bg-destructive-soft"
                            onClick={async () => {
                              if (!organizationId) return
                              await revokeOrganizationInvitation({ data: { organizationId, invitationId: inv.id } })
                              void queryClient.invalidateQueries({ queryKey: ['org-invitations', organizationId] })
                            }}
                          >
                            {t('common.revoke')}
                          </Button>
                        </div>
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
            <Alert variant="info">
              <Sparkles className="size-4" />
              <AlertDescription>{t('settings.aiOptionalNote')}</AlertDescription>
            </Alert>

            {/* Index Status with Progress Bar */}
            {indexStatusQuery.data && (
              <Card className="overflow-hidden">
                <CardHeader className="flex-row flex-wrap items-center justify-between gap-3 space-y-0 pb-3">
                  <div className="flex items-start gap-3">
                    <TintedIcon icon={Database} tone="neutral" />
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <CardTitle>{t('settings.indexStatusTitle')}</CardTitle>
                        <StatusPulse
                          tone={indexStatusQuery.data.embeddingConfigured ? 'healthy' : 'neutral'}
                          label={indexStatusQuery.data.embeddingConfigured ? t('common.active') : t('common.disabled')}
                        />
                      </div>
                      <CardDescription>
                        {t('settings.indexedMessages', {
                          indexed: formatNumber(indexStatusQuery.data.indexed, locale),
                          total: formatNumber(indexStatusQuery.data.total, locale),
                        })}
                      </CardDescription>
                    </div>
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
                <CardContent className="pt-0">
                  <div
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round(indexPct)}
                    aria-label={t('settings.indexStatusTitle')}
                    className="h-2 w-full rounded-full bg-muted overflow-hidden"
                  >
                    <div
                      className="h-full rounded-full bg-primary transition-[width] duration-500"
                      style={{ width: `${indexPct}%` }}
                    />
                  </div>
                </CardContent>
              </Card>
            )}

            {/* Embedding Model */}
            <Card>
              <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0 pb-4 border-b">
                <div className="flex items-start gap-3">
                  <ProviderBrandIcon driver="embedding" />
                  <div>
                    <CardTitle>{t('settings.embeddingTitle')}</CardTitle>
                    <CardDescription>{t('settings.aiSearchSubtitle')}</CardDescription>
                  </div>
                </div>
                {embeddingCfg?.envDetected && (
                  <Badge variant="secondary" className="gap-1">
                    <Lock className="size-3" />
                    <span>{t('common.lockedByEnv')}</span>
                  </Badge>
                )}
              </CardHeader>
              <CardContent className="pt-5">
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
                      type="button"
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
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="text-destructive hover:text-destructive hover:bg-destructive/10"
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
              <CardHeader className="pb-4 border-b">
                <div className="flex items-center gap-3">
                  <ProviderBrandIcon driver={rerankDriver} />
                  <CardTitle>{t('settings.rerankerTitle')}</CardTitle>
                </div>
              </CardHeader>
              <CardContent className="pt-5">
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
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="text-destructive hover:text-destructive hover:bg-destructive-soft"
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
            <CardHeader className="pb-4 border-b">
              <div className="flex items-start gap-3">
                <TintedIcon icon={ShieldCheck} tone="neutral" />
                <div>
                  <CardTitle>{t('settings.securityTitle')}</CardTitle>
                  <CardDescription>{t('settings.securitySubtitle')}</CardDescription>
                </div>
              </div>
            </CardHeader>
            <CardContent className="pt-5 space-y-4">
              <Alert variant="info">
                <ShieldCheck className="size-4" />
                <AlertDescription>{t('settings.securityEnvNote')}</AlertDescription>
              </Alert>

              <div className="flex flex-wrap items-center justify-between gap-4 rounded-lg border p-4">
                <div className="flex items-start gap-3">
                  <TintedIcon icon={Fingerprint} tone="neutral" />
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <p className="text-sm font-medium">{t('settings.managePasskeys')}</p>
                      <StatusPulse
                        tone={capabilities.passkeyEnabled ? 'healthy' : 'neutral'}
                        label={capabilities.passkeyEnabled ? t('common.enabled') : t('common.disabled')}
                      />
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {capabilities.passkeyEnabled ? t('common.enabled') : t('settings.passkeyUnavailable')}
                    </p>
                  </div>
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

/** Miniature app layout rendered with the real design tokens of the given color scheme. */
function ThemePreview({ scheme }: { scheme: 'light' | 'dark' }) {
  return (
    <div data-theme={scheme} className="flex h-full w-full bg-background">
      <div className="w-1/4 space-y-1.5 border-r border-sidebar-border bg-sidebar p-1.5">
        <div className="h-2 w-full rounded-sm bg-primary" />
        <div className="h-1.5 w-4/5 rounded-sm bg-muted-foreground/40" />
        <div className="h-1.5 w-3/5 rounded-sm bg-muted-foreground/25" />
      </div>
      <div className="flex-1 space-y-1.5 p-2">
        <div className="h-2 w-1/2 rounded-sm bg-foreground/30" />
        <div className="grid grid-cols-2 gap-1.5">
          <div className="h-8 rounded-sm border bg-card" />
          <div className="h-8 rounded-sm border bg-card" />
        </div>
      </div>
    </div>
  )
}
