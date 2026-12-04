import { formatDate, formatNumber, SUPPORTED_LOCALES, type Locale } from '@openagentinbox/i18n'
import type { Theme } from '@openagentinbox/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import {
  BookOpen,
  Building2,
  Check,
  Copy,
  Database,
  Fingerprint,
  Globe,
  Image as ImageIcon,
  KeyRound,
  Languages,
  Lock,
  Mail,
  Monitor,
  Moon,
  Palette,
  RefreshCw,
  Settings,
  Shield,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Trash2,
  User,
  UserPlus,
  Users,
} from 'lucide-react'
import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { z } from 'zod'
import { LetterAvatar, ProviderBrandIcon, StatusPulse, TintedIcon } from '@/components/brand-icons'
import { PageHeader } from '@/components/page-header'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { useToast } from '@/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { authClient } from '@/lib/auth-client'
import { ACCENT_PRESETS, usePreferences, type AccentColor } from '@/lib/preferences'
import { systemSettingsQuery } from '@/lib/system-settings'
import { cn } from '@/lib/utils'
import { useWorkspace } from '@/lib/workspace'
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

const settingsTabSchema = z.enum(['preferences', 'security', 'workspace', 'ai', 'system'])
type SettingsTab = z.infer<typeof settingsTabSchema>

export const Route = createFileRoute('/_app/settings')({
  validateSearch: z.object({
    tab: settingsTabSchema.optional(),
  }),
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

const ACCENT_SWATCHES: Record<AccentColor, string> = {
  indigo: 'oklch(0.55 0.22 266)',
  blue: 'oklch(0.56 0.21 250)',
  violet: 'oklch(0.56 0.23 292)',
  emerald: 'oklch(0.56 0.165 160)',
  rose: 'oklch(0.58 0.22 14)',
  amber: 'oklch(0.65 0.175 55)',
}

function extractTotpSecret(uri: string): string {
  try {
    return new URL(uri).searchParams.get('secret') ?? ''
  } catch {
    return ''
  }
}

function SettingsPage() {
  const { t } = useTranslation()
  const { notify } = useToast()
  const navigate = useNavigate()
  const routeSearch = Route.useSearch()
  const {
    locale,
    theme,
    accent,
    timezone,
    loadRemoteImages,
    setLocale,
    setTheme,
    setAccent,
    setTimezone,
    setLoadRemoteImages,
  } = usePreferences()
  const { user, organizationId, activeOrganization, refreshOrganizations, isPlatformAdmin, enhancedAvatar } = useWorkspace()
  const queryClient = useQueryClient()

  const canManageWorkspace =
    isPlatformAdmin || activeOrganization?.role === 'owner' || activeOrganization?.role === 'admin'

  const userNavItems = useMemo(
    () =>
      [
        { id: 'preferences' as const, icon: Palette, label: t('settings.tabs.preferences') },
        { id: 'security' as const, icon: ShieldCheck, label: t('settings.tabs.security') },
      ],
    [t],
  )

  const adminNavItems = useMemo(() => {
    const items: { id: SettingsTab; icon: typeof Building2; label: string }[] = []
    if (canManageWorkspace) {
      items.push({ id: 'workspace', icon: Building2, label: t('settings.tabs.workspace') })
    }
    if (isPlatformAdmin) {
      items.push({ id: 'ai', icon: Sparkles, label: t('settings.tabs.aiSearch') })
      items.push({ id: 'system', icon: SlidersHorizontal, label: t('settings.tabs.system') })
    }
    return items
  }, [canManageWorkspace, isPlatformAdmin, t])

  const allowedTabs = useMemo(
    () => new Set<SettingsTab>([...userNavItems.map((i) => i.id), ...adminNavItems.map((i) => i.id)]),
    [userNavItems, adminNavItems],
  )

  const activeTab: SettingsTab =
    routeSearch.tab && allowedTabs.has(routeSearch.tab) ? routeSearch.tab : 'preferences'

  function selectTab(next: SettingsTab) {
    void navigate({
      to: '/settings',
      search: next === 'preferences' ? {} : { tab: next },
      replace: true,
    })
  }

  const setEnhancedAvatar = useMutation({
    mutationFn: (enabled: boolean) => updateSystemSettings({ data: { enhancedAvatar: enabled } }),
    onSuccess: async (settings) => {
      await queryClient.cancelQueries({ queryKey: systemSettingsQuery.queryKey })
      queryClient.setQueryData(systemSettingsQuery.queryKey, settings)
      notify(t('common.savedSuccessfully'), 'success')
    },
    onError: () => notify(t('common.unexpectedError'), 'error'),
  })

  // Security: Two-Factor Authentication & Passkeys (always available)
  const [twoFactorEnabled, setTwoFactorEnabled] = useState(Boolean(user.twoFactorEnabled))
  const [twoFactorPassword, setTwoFactorPassword] = useState('')
  const [twoFactorCode, setTwoFactorCode] = useState('')
  const [totpSetup, setTotpSetup] = useState<{ totpURI: string; secret: string; backupCodes: string[] } | null>(null)
  const [backupCodesNotice, setBackupCodesNotice] = useState<string[] | null>(null)
  const [securityBusy, setSecurityBusy] = useState(false)
  const [passkeyName, setPasskeyName] = useState('')

  useEffect(() => {
    setTwoFactorEnabled(Boolean(user.twoFactorEnabled))
  }, [user.twoFactorEnabled])

  const passkeysQuery = useQuery({
    queryKey: ['user-passkeys'],
    enabled: activeTab === 'security',
    queryFn: async () => {
      const res = await authClient.passkey.listUserPasskeys()
      if (res?.error) throw new Error(res.error.message || 'Failed to load passkeys')
      return res?.data ?? []
    },
  })

  async function copySecurityText(value: string) {
    try {
      await navigator.clipboard.writeText(value)
      notify(t('common.copied'), 'success')
    } catch {
      notify(t('common.unexpectedError'), 'error')
    }
  }

  async function handleStartTwoFactor(event: FormEvent) {
    event.preventDefault()
    if (!twoFactorPassword) return
    setSecurityBusy(true)
    try {
      const res = await authClient.twoFactor.enable({ password: twoFactorPassword })
      if (res.error || !res.data || !('totpURI' in res.data)) {
        notify(res.error?.message || t('common.unexpectedError'), 'error')
        return
      }
      setTotpSetup({
        totpURI: res.data.totpURI,
        secret: extractTotpSecret(res.data.totpURI),
        backupCodes: res.data.backupCodes ?? [],
      })
      setTwoFactorPassword('')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setSecurityBusy(false)
    }
  }

  async function handleVerifyTwoFactor(event: FormEvent) {
    event.preventDefault()
    if (!twoFactorCode.trim()) return
    setSecurityBusy(true)
    try {
      const res = await authClient.twoFactor.verifyTotp({ code: twoFactorCode.trim() })
      if (res.error) {
        notify(res.error.message || t('common.unexpectedError'), 'error')
        return
      }
      setTwoFactorEnabled(true)
      setBackupCodesNotice(totpSetup?.backupCodes ?? null)
      setTotpSetup(null)
      setTwoFactorCode('')
      notify(t('settings.twoFactorEnabledToast'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setSecurityBusy(false)
    }
  }

  async function handleDisableTwoFactor(event: FormEvent) {
    event.preventDefault()
    if (!twoFactorPassword) return
    setSecurityBusy(true)
    try {
      const res = await authClient.twoFactor.disable({ password: twoFactorPassword })
      if (res.error) {
        notify(res.error.message || t('common.unexpectedError'), 'error')
        return
      }
      setTwoFactorEnabled(false)
      setBackupCodesNotice(null)
      setTwoFactorPassword('')
      notify(t('settings.twoFactorDisabledToast'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setSecurityBusy(false)
    }
  }

  async function handleAddPasskey(event: FormEvent) {
    event.preventDefault()
    setSecurityBusy(true)
    try {
      const res = await authClient.passkey.addPasskey(
        passkeyName.trim() ? { name: passkeyName.trim() } : undefined,
      )
      if (res?.error) {
        notify(res.error.message || t('common.unexpectedError'), 'error')
        return
      }
      setPasskeyName('')
      void queryClient.invalidateQueries({ queryKey: ['user-passkeys'] })
      notify(t('settings.passkeyAdded'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setSecurityBusy(false)
    }
  }

  async function handleDeletePasskey(id: string) {
    setSecurityBusy(true)
    try {
      const res = await authClient.passkey.deletePasskey({ id })
      if (res?.error) {
        notify(res.error.message || t('common.unexpectedError'), 'error')
        return
      }
      void queryClient.invalidateQueries({ queryKey: ['user-passkeys'] })
      notify(t('settings.passkeyDeleted'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setSecurityBusy(false)
    }
  }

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
    enabled: Boolean(organizationId) && canManageWorkspace,
    queryFn: () => listOrganizationMembers({ data: { organizationId: organizationId! } }),
  })
  const invitationsQuery = useQuery({
    queryKey: ['org-invitations', organizationId],
    enabled: Boolean(organizationId) && canManageWorkspace,
    queryFn: () => listOrganizationInvitations({ data: { organizationId: organizationId! } }),
  })
  const pendingInvitations =
    invitationsQuery.data?.filter((inv) => inv.status === 'pending' && inv.expiresAt > new Date()) ?? []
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
    <div className="workspace-page max-w-6xl animate-page-in" data-route="settings">
      <PageHeader icon={Settings} title={t('settings.title')} description={t('settings.subtitle')} />

      <div className="grid gap-6 lg:grid-cols-[248px_1fr] items-start">
        {/* Left Navigation — Clearly separated User Settings vs Admin Settings */}
        <Card className="p-3 gap-4 lg:sticky lg:top-6">
          <nav aria-label={t('settings.title')} className="space-y-4">
            {/* User Settings Group */}
            <div className="space-y-1.5">
              <div className="px-2.5 pt-1 space-y-0.5">
                <div className="flex items-center gap-1.5 text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
                  <User className="size-3" />
                  <span>{t('settings.groups.user')}</span>
                </div>
                <p className="text-2xs text-muted-foreground/80 leading-snug">{t('settings.groups.userHint')}</p>
              </div>
              <div className="space-y-0.5">
                {userNavItems.map((item) => {
                  const Icon = item.icon
                  const active = activeTab === item.id
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => selectTab(item.id)}
                      aria-current={active ? 'page' : undefined}
                      className={cn(
                        'w-full flex items-center gap-2.5 rounded-xl px-3 py-2 text-sm font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                        active
                          ? 'bg-accent text-accent-foreground font-semibold'
                          : 'text-muted-foreground hover:bg-muted/80 hover:text-foreground',
                      )}
                    >
                      <Icon className="size-4 shrink-0" />
                      <span className="truncate">{item.label}</span>
                    </button>
                  )
                })}
              </div>
            </div>

            {/* Admin Settings Group */}
            {adminNavItems.length > 0 && (
              <>
                <div className="h-px bg-border/70 mx-2" />
                <div className="space-y-1.5">
                  <div className="px-2.5 pt-0.5 space-y-0.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
                        <Shield className="size-3 text-primary" />
                        <span>{t('settings.groups.admin')}</span>
                      </span>
                      <Badge variant="default" className="px-2 py-0 text-[10px]">
                        {t('settings.roles.admin')}
                      </Badge>
                    </div>
                    <p className="text-2xs text-muted-foreground/80 leading-snug">{t('settings.groups.adminHint')}</p>
                  </div>
                  <div className="space-y-0.5">
                    {adminNavItems.map((item) => {
                      const Icon = item.icon
                      const active = activeTab === item.id
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => selectTab(item.id)}
                          aria-current={active ? 'page' : undefined}
                          className={cn(
                            'w-full flex items-center gap-2.5 rounded-xl px-3 py-2 text-sm font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                            active
                              ? 'bg-accent text-accent-foreground font-semibold'
                              : 'text-muted-foreground hover:bg-muted/80 hover:text-foreground',
                          )}
                        >
                          <Icon className="size-4 shrink-0" />
                          <span className="truncate">{item.label}</span>
                        </button>
                      )
                    })}
                  </div>
                </div>
              </>
            )}
          </nav>
        </Card>

        {/* Right Content Area */}
        <div className="min-w-0 space-y-5 animate-page-in" key={activeTab}>
          {/* USER SETTINGS: Appearance, Accent Color, Language & Timezone */}
          {activeTab === 'preferences' && (
            <Card>
              <CardHeader className="pb-4 border-b border-border/70">
                <div className="flex items-start gap-3">
                  <TintedIcon icon={Palette} tone="primary" />
                  <div>
                    <CardTitle>{t('settings.preferencesTitle')}</CardTitle>
                    <CardDescription>{t('settings.preferencesSubtitle')}</CardDescription>
                  </div>
                </div>
              </CardHeader>
              <CardContent className="p-0 divide-y divide-border/70">
                {/* Compact Theme Mode Row */}
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between px-6 py-4">
                  <div className="space-y-0.5 min-w-0">
                    <Label className="text-sm font-medium">{t('settings.themeLabel')}</Label>
                    <p className="text-xs text-muted-foreground">{t('settings.themeHint')}</p>
                  </div>
                  <div
                    role="radiogroup"
                    aria-label={t('settings.themeLabel')}
                    className="inline-flex items-center rounded-xl border border-border/70 bg-muted/80 p-1 gap-0.5 shrink-0 w-fit"
                  >
                    {(['light', 'dark', 'system'] as Theme[]).map((mode) => {
                      const active = theme === mode
                      const ModeIcon = mode === 'light' ? Sun : mode === 'dark' ? Moon : Monitor
                      return (
                        <button
                          key={mode}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          onClick={() => setTheme(mode)}
                          className={cn(
                            'inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                            active
                              ? 'bg-card text-foreground ring-1 ring-border/75 font-semibold'
                              : 'text-muted-foreground hover:text-foreground',
                          )}
                        >
                          <ModeIcon className="size-3.5" />
                          <span>{t(`theme.${mode}`)}</span>
                        </button>
                      )
                    })}
                  </div>
                </div>

                {/* Personalized Accent Color Row */}
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between px-6 py-4">
                  <div className="space-y-0.5 min-w-0">
                    <Label className="text-sm font-medium">{t('settings.accentLabel')}</Label>
                    <p className="text-xs text-muted-foreground">{t('settings.accentHint')}</p>
                  </div>
                  <div
                    role="radiogroup"
                    aria-label={t('settings.accentLabel')}
                    className="flex flex-wrap items-center gap-2.5 shrink-0"
                  >
                    {ACCENT_PRESETS.map((preset) => {
                      const active = accent === preset
                      const label = t(`settings.accents.${preset}`)
                      return (
                        <Tooltip key={preset}>
                          <TooltipTrigger asChild>
                            <button
                              type="button"
                              role="radio"
                              aria-checked={active}
                              aria-label={label}
                              onClick={() => setAccent(preset)}
                              style={{ backgroundColor: ACCENT_SWATCHES[preset] }}
                              className={cn(
                                'relative inline-flex size-7 items-center justify-center rounded-full transition-transform duration-150 cursor-pointer hover:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card',
                                active && 'ring-2 ring-offset-2 ring-offset-card ring-primary scale-105',
                              )}
                            >
                              {active && <Check className="size-3.5 text-white stroke-[2.75]" />}
                            </button>
                          </TooltipTrigger>
                          <TooltipContent>{label}</TooltipContent>
                        </Tooltip>
                      )
                    })}
                  </div>
                </div>

                {/* Compact Language Select Row */}
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between px-6 py-4">
                  <div className="space-y-0.5 min-w-0">
                    <Label htmlFor="pref-language" className="text-sm font-medium inline-flex items-center gap-1.5">
                      <Languages className="size-3.5 text-muted-foreground" />
                      <span>{t('settings.languageLabel')}</span>
                    </Label>
                    <p className="text-xs text-muted-foreground">{t('settings.languageHint')}</p>
                  </div>
                  <Select value={locale} onValueChange={(v) => setLocale(v as Locale)}>
                    <SelectTrigger id="pref-language" className="w-full sm:w-52 shrink-0">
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
                </div>

                {/* Compact Timezone Select Row */}
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between px-6 py-4">
                  <div className="space-y-0.5 min-w-0">
                    <Label htmlFor="pref-timezone" className="text-sm font-medium inline-flex items-center gap-1.5">
                      <Globe className="size-3.5 text-muted-foreground" />
                      <span>{t('settings.timezoneLabel')}</span>
                    </Label>
                    <p className="text-xs text-muted-foreground">{t('settings.timezoneHint')}</p>
                  </div>
                  <Select value={timezone} onValueChange={(v) => setTimezone(v)}>
                    <SelectTrigger id="pref-timezone" className="w-full sm:w-60 shrink-0">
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
                </div>

                {/* External Images Privacy Toggle */}
                <div className="flex items-start justify-between gap-4 px-6 py-4">
                  <div className="min-w-0 space-y-0.5">
                    <Label htmlFor="pref-remote-images" className="text-sm font-medium inline-flex items-center gap-1.5">
                      <ImageIcon className="size-3.5 text-muted-foreground" />
                      <span>{t('settings.remoteImagesLabel')}</span>
                    </Label>
                    <p id="pref-remote-images-hint" className="text-xs text-muted-foreground">
                      {t('settings.remoteImagesHint')}
                    </p>
                  </div>
                  <Switch
                    id="pref-remote-images"
                    aria-describedby="pref-remote-images-hint"
                    checked={loadRemoteImages}
                    onCheckedChange={setLoadRemoteImages}
                    className="mt-0.5 shrink-0"
                  />
                </div>
              </CardContent>
            </Card>
          )}

          {/* USER SETTINGS: Account Security (Always available — no env gate) */}
          {activeTab === 'security' && (
            <>
              {/* Two-Factor Authentication */}
              <Card>
                <CardHeader className="flex-row flex-wrap items-center justify-between gap-3 space-y-0 pb-4 border-b border-border/70">
                  <div className="flex items-start gap-3">
                    <TintedIcon icon={ShieldCheck} tone="primary" />
                    <div>
                      <CardTitle>{t('settings.twoFactorTitle')}</CardTitle>
                      <CardDescription>{t('settings.twoFactorSubtitle')}</CardDescription>
                    </div>
                  </div>
                  <StatusPulse
                    tone={twoFactorEnabled ? 'healthy' : 'neutral'}
                    label={twoFactorEnabled ? t('common.enabled') : t('common.disabled')}
                  />
                </CardHeader>
                <CardContent className="pt-5 space-y-4">
                  {!twoFactorEnabled && !totpSetup && (
                    <form onSubmit={handleStartTwoFactor} className="flex flex-col sm:flex-row gap-2 max-w-md">
                      <Input
                        type="password"
                        value={twoFactorPassword}
                        onChange={(e) => setTwoFactorPassword(e.target.value)}
                        placeholder={t('settings.twoFactorPasswordPlaceholder')}
                        aria-label={t('settings.twoFactorPasswordPlaceholder')}
                        autoComplete="current-password"
                        required
                      />
                      <Button type="submit" size="sm" disabled={securityBusy || !twoFactorPassword} className="shrink-0">
                        {t('settings.enableTwoFactor')}
                      </Button>
                    </form>
                  )}

                  {totpSetup && (
                    <div className="space-y-4 max-w-xl">
                      <p className="text-xs text-muted-foreground">{t('settings.twoFactorSetupHint')}</p>

                      {totpSetup.secret && (
                        <div className="space-y-1.5">
                          <Label className="text-xs">{t('settings.twoFactorSecret')}</Label>
                          <div className="flex items-center gap-2">
                            <code className="flex-1 rounded-xl border border-border/80 bg-muted/40 px-3 py-2 font-mono text-xs break-all select-all">
                              {totpSetup.secret}
                            </code>
                            <Button
                              type="button"
                              variant="outline"
                              size="icon-sm"
                              onClick={() => void copySecurityText(totpSetup.secret)}
                              aria-label={t('common.copy')}
                            >
                              <Copy className="size-3.5" />
                            </Button>
                          </div>
                        </div>
                      )}

                      <div className="space-y-1.5">
                        <Label className="text-xs">{t('settings.twoFactorUri')}</Label>
                        <div className="flex items-center gap-2">
                          <code className="flex-1 rounded-xl border border-border/80 bg-muted/40 px-3 py-2 font-mono text-[11px] break-all select-all">
                            {totpSetup.totpURI}
                          </code>
                          <Button
                            type="button"
                            variant="outline"
                            size="icon-sm"
                            onClick={() => void copySecurityText(totpSetup.totpURI)}
                            aria-label={t('common.copy')}
                          >
                            <Copy className="size-3.5" />
                          </Button>
                        </div>
                      </div>

                      <form onSubmit={handleVerifyTwoFactor} className="flex flex-col sm:flex-row gap-2 pt-1">
                        <Input
                          value={twoFactorCode}
                          onChange={(e) => setTwoFactorCode(e.target.value)}
                          placeholder={t('settings.twoFactorVerifyCode')}
                          aria-label={t('settings.twoFactorVerifyCode')}
                          inputMode="numeric"
                          autoComplete="one-time-code"
                          maxLength={8}
                          className="sm:w-48 font-mono tracking-widest"
                          required
                        />
                        <Button type="submit" size="sm" disabled={securityBusy || !twoFactorCode.trim()}>
                          {t('settings.verifyTwoFactor')}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setTotpSetup(null)
                            setTwoFactorCode('')
                          }}
                        >
                          {t('common.cancel')}
                        </Button>
                      </form>
                    </div>
                  )}

                  {twoFactorEnabled && (
                    <div className="space-y-4">
                      {backupCodesNotice && backupCodesNotice.length > 0 && (
                        <div className="rounded-xl border border-border/80 bg-muted/35 p-4 space-y-2.5 max-w-xl">
                          <div className="flex items-center justify-between gap-2">
                            <p className="text-xs font-semibold">{t('settings.twoFactorBackupCodes')}</p>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => void copySecurityText(backupCodesNotice.join('\n'))}
                            >
                              <Copy className="size-3.5" />
                              <span>{t('common.copy')}</span>
                            </Button>
                          </div>
                          <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5 font-mono text-xs">
                            {backupCodesNotice.map((code) => (
                              <span key={code} className="rounded-lg border border-border/60 bg-background px-2.5 py-1 text-center">
                                {code}
                              </span>
                            ))}
                          </div>
                        </div>
                      )}

                      <form onSubmit={handleDisableTwoFactor} className="flex flex-col sm:flex-row gap-2 max-w-md">
                        <Input
                          type="password"
                          value={twoFactorPassword}
                          onChange={(e) => setTwoFactorPassword(e.target.value)}
                          placeholder={t('settings.twoFactorPasswordPlaceholder')}
                          aria-label={t('settings.twoFactorPasswordPlaceholder')}
                          autoComplete="current-password"
                          required
                        />
                        <Button
                          type="submit"
                          variant="outline"
                          size="sm"
                          disabled={securityBusy || !twoFactorPassword}
                          className="shrink-0 text-destructive hover:text-destructive hover:bg-destructive-soft"
                        >
                          {t('settings.disableTwoFactor')}
                        </Button>
                      </form>
                    </div>
                  )}
                </CardContent>
              </Card>

              {/* Passkeys */}
              <Card>
                <CardHeader className="pb-4 border-b border-border/70">
                  <div className="flex items-start gap-3">
                    <TintedIcon icon={Fingerprint} tone="neutral" />
                    <div>
                      <CardTitle>{t('settings.managePasskeys')}</CardTitle>
                      <CardDescription>{t('settings.passkeysSubtitle')}</CardDescription>
                    </div>
                  </div>
                </CardHeader>
                <CardContent className="pt-5 space-y-4">
                  <form onSubmit={handleAddPasskey} className="flex flex-col sm:flex-row gap-2 max-w-md">
                    <Input
                      value={passkeyName}
                      onChange={(e) => setPasskeyName(e.target.value)}
                      placeholder={t('settings.passkeyNamePlaceholder')}
                      aria-label={t('settings.passkeyNamePlaceholder')}
                    />
                    <Button type="submit" variant="outline" size="sm" disabled={securityBusy} className="shrink-0">
                      <KeyRound className="size-3.5" />
                      <span>{t('settings.addPasskey')}</span>
                    </Button>
                  </form>

                  {(passkeysQuery.data?.length ?? 0) === 0 ? (
                    <p className="text-xs text-muted-foreground">{t('settings.noPasskeys')}</p>
                  ) : (
                    <div className="divide-y divide-border/70 rounded-xl border border-border/80 overflow-hidden">
                      {(passkeysQuery.data ?? []).map((pk) => (
                        <div key={pk.id} className="flex items-center justify-between gap-3 px-4 py-3 text-xs">
                          <div className="flex items-center gap-3 min-w-0">
                            <TintedIcon icon={KeyRound} tone="neutral" size="sm" />
                            <div className="min-w-0">
                              <p className="text-sm font-medium truncate">{pk.name || t('settings.unnamedPasskey')}</p>
                              <p className="text-2xs text-muted-foreground tabular-nums">
                                {formatDate(new Date(pk.createdAt), locale, timezone)}
                              </p>
                            </div>
                          </div>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            className="hover:bg-destructive-soft"
                            disabled={securityBusy}
                            aria-label={t('common.delete')}
                            onClick={() => void handleDeletePasskey(pk.id)}
                          >
                            <Trash2 className="size-3.5 text-destructive" />
                          </Button>
                        </div>
                      ))}
                    </div>
                  )}
                </CardContent>
              </Card>
            </>
          )}

          {/* ADMIN SETTINGS: Workspace & Team */}
          {activeTab === 'workspace' && canManageWorkspace && (
            <>
              <Card>
                <CardHeader className="pb-4 border-b border-border/70">
                  <div className="flex items-center gap-3">
                    <TintedIcon icon={Building2} tone="primary" />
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
                <CardHeader className="pb-4 border-b border-border/70">
                  <div className="flex items-center gap-3">
                    <TintedIcon icon={Users} tone="neutral" />
                    <CardTitle>{t('settings.membersTitle')}</CardTitle>
                  </div>
                </CardHeader>
                <CardContent className="pt-5 space-y-4">
                  <form onSubmit={handleInvite} className="flex flex-col sm:flex-row gap-2 rounded-xl border border-border/75 bg-muted/40 p-2.5">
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
                    <Button type="submit" size="sm" disabled={busy} className="h-9 rounded-xl shrink-0">
                      <UserPlus className="size-3.5" />
                      <span>{t('settings.inviteMember')}</span>
                    </Button>
                  </form>

                  <div className="divide-y divide-border/70 rounded-xl border border-border/80 overflow-hidden">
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
                            <SelectTrigger className="h-8 w-28 text-xs rounded-lg">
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
                      <div className="divide-y divide-border/70 rounded-xl border border-border/80 overflow-hidden">
                        {pendingInvitations.map((inv) => (
                          <div key={inv.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs">
                            <div className="flex min-w-0 items-center gap-2.5">
                              <TintedIcon icon={Mail} tone="warning" size="sm" />
                              <span className="min-w-0 break-all font-medium">{inv.email}</span>
                              <Badge variant="secondary">
                                {inv.role === 'admin' || inv.role === 'member' || inv.role === 'viewer'
                                  ? t(`settings.roles.${inv.role}`)
                                  : inv.role}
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
            </>
          )}

          {/* ADMIN SETTINGS: AI Search (Platform Admin Only) */}
          {activeTab === 'ai' && isPlatformAdmin && (
            <>
              <Alert variant="info">
                <Sparkles className="size-4" />
                <AlertDescription>{t('settings.aiOptionalNote')}</AlertDescription>
              </Alert>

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

              <Card>
                <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0 pb-4 border-b border-border/70">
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
                          className="text-destructive hover:text-destructive hover:bg-destructive-soft"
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

              <Card>
                <CardHeader className="pb-4 border-b border-border/70">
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
            </>
          )}

          {/* ADMIN SETTINGS: Platform System & Setup Guide (Platform Admin Only) */}
          {activeTab === 'system' && isPlatformAdmin && (
            <>
              <Card>
                <CardHeader className="pb-4 border-b border-border/70">
                  <div className="flex items-start gap-3">
                    <TintedIcon icon={SlidersHorizontal} tone="primary" />
                    <div>
                      <CardTitle>{t('settings.tabs.system')}</CardTitle>
                      <CardDescription>{t('settings.systemSubtitle')}</CardDescription>
                    </div>
                  </div>
                </CardHeader>
                <CardContent className="p-0 divide-y divide-border/70">
                  <div className="flex items-start justify-between gap-4 px-6 py-4">
                    <div className="min-w-0 space-y-1">
                      <Label htmlFor="enhanced-avatar" className="text-sm font-medium">
                        {t('settings.enhancedAvatar')}
                      </Label>
                      <p id="enhanced-avatar-description" className="text-xs text-muted-foreground leading-relaxed">
                        {t('settings.enhancedAvatarDescription')}
                      </p>
                    </div>
                    <Switch
                      id="enhanced-avatar"
                      aria-describedby="enhanced-avatar-description"
                      aria-busy={setEnhancedAvatar.isPending || undefined}
                      checked={setEnhancedAvatar.isPending ? setEnhancedAvatar.variables ?? enhancedAvatar : enhancedAvatar}
                      disabled={setEnhancedAvatar.isPending}
                      onCheckedChange={(checked) => setEnhancedAvatar.mutate(checked)}
                      className="mt-0.5 shrink-0"
                    />
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-4 px-6 py-4">
                    <div className="flex items-start gap-3 min-w-0">
                      <TintedIcon icon={BookOpen} tone="neutral" size="sm" className="mt-0.5" />
                      <div className="min-w-0 space-y-0.5">
                        <p className="text-sm font-medium text-foreground">{t('settings.setupWizardCardTitle')}</p>
                        <p className="text-xs text-muted-foreground leading-relaxed">{t('settings.setupWizardCardHint')}</p>
                      </div>
                    </div>
                    <Button variant="outline" size="sm" asChild className="shrink-0">
                      <Link to="/setup">
                        <BookOpen className="size-3.5" />
                        <span>{t('settings.reopenSetup')}</span>
                      </Link>
                    </Button>
                  </div>
                </CardContent>
              </Card>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
