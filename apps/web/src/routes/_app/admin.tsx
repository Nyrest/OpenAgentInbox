import { Skeleton } from '@/components/ui/skeleton'
import { formatDate, formatNumber } from '@openagentinbox/i18n'
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query'
import { createFileRoute, Link, useHydrated, useNavigate } from '@tanstack/react-router'
import { BookOpen, Database, RefreshCw, Shield, SlidersHorizontal, Sparkles, Users } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { z } from 'zod'
import { DecisionModelSettings } from '@/components/decision-model-settings'
import { AIModelSettings } from '@/components/ai-model-settings'
import { StatusPulse, TintedIcon } from '@/components/brand-icons'
import { PageHeader } from '@/components/page-header'
import { PublicAddressSetting } from '@/components/provider-setup'
import { SettingsLinkDialog } from '@/components/settings-link-dialog'
import { SettingsPending } from '@/components/page-pending'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useToast } from '@/components/ui/toast'
import { usePreferences } from '@/lib/preferences'
import { isAdmin, requireAdmin } from '@/lib/queries/session'
import { aiProvidersOptions, indexStatusOptions, usersOptions } from '@/lib/queries/settings'
import { systemSettingsQuery } from '@/lib/system-settings'
import { useWorkspace } from '@/lib/workspace'
import { createPasswordResetLink } from '@/server/auth.functions'
import { reindexMail } from '@/server/search.functions'
import { updateSystemSettings } from '@/server/system-settings.functions'

export const Route = createFileRoute('/_app/admin')({
  validateSearch: z.object({ tab: z.enum(['general', 'ai', 'users']).optional() }),
  beforeLoad: ({ context }) => requireAdmin(context.session.user.role),
  pendingComponent: SettingsPending,
  component: Administration,
})

function Administration() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const tab = Route.useSearch().tab ?? 'general'
  return (
    <div className="workspace-page max-w-6xl" data-route="admin">
      <PageHeader icon={Shield} title={t('settings.adminTitle')} description={t('settings.adminSubtitle')} />
      <Tabs value={tab} onValueChange={next => void navigate({
        to: '/admin', resetScroll: false, search: next === 'ai' || next === 'users' ? { tab: next } : {}, replace: true,
      })}>
        <TabsList aria-label={t('settings.adminTitle')}>
          <TabsTrigger value="general"><SlidersHorizontal className="size-4" />{t('settings.tabs.general')}</TabsTrigger>
          <TabsTrigger value="ai" prefetch={() => {
            void queryClient.prefetchQuery(aiProvidersOptions)
            void queryClient.prefetchQuery(indexStatusOptions)
          }}><Sparkles className="size-4" />{t('settings.tabs.aiSearch')}</TabsTrigger>
          <TabsTrigger value="users" prefetch={() => queryClient.prefetchQuery(usersOptions)}><Users className="size-4" />{t('settings.tabs.users')}</TabsTrigger>
        </TabsList>
        <TabsContent value="general"><GeneralSettings /></TabsContent>
        <TabsContent value="ai" className="space-y-5"><SearchSettings /></TabsContent>
        <TabsContent value="users"><InstanceUsers /></TabsContent>
      </Tabs>
    </div>
  )
}

function GeneralSettings() {
  const { t } = useTranslation()
  const { notify } = useToast()
  const { enhancedAvatar } = useWorkspace()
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

  const { data: systemSettings } = useQuery(systemSettingsQuery)
  const allowSignUp = systemSettings?.allowSignUp ?? false
  const setAllowSignUp = useMutation({
    mutationFn: (enabled: boolean) => updateSystemSettings({ data: { allowSignUp: enabled } }),
    onSuccess: async (settings) => {
      await queryClient.cancelQueries({ queryKey: systemSettingsQuery.queryKey })
      queryClient.setQueryData(systemSettingsQuery.queryKey, settings)
      notify(t('common.savedSuccessfully'), 'success')
    },
    onError: () => notify(t('common.unexpectedError'), 'error'),
  })

  return (
    <Card>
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

        <div className="flex items-start justify-between gap-4 px-6 py-4">
          <div className="min-w-0 space-y-1">
            <Label htmlFor="allow-sign-up" className="text-sm font-medium">
              {t('settings.allowSignUp')}
            </Label>
            <p id="allow-sign-up-description" className="text-xs text-muted-foreground leading-relaxed">
              {t('settings.allowSignUpDescription')}
            </p>
          </div>
          <Switch
            id="allow-sign-up"
            aria-describedby="allow-sign-up-description"
            aria-busy={setAllowSignUp.isPending || undefined}
            checked={setAllowSignUp.isPending ? setAllowSignUp.variables ?? allowSignUp : allowSignUp}
            disabled={setAllowSignUp.isPending}
            onCheckedChange={(checked) => setAllowSignUp.mutate(checked)}
            className="mt-0.5 shrink-0"
          />
        </div>

        <div className="space-y-3 px-6 py-4">
          <div className="min-w-0 space-y-1">
            <Label htmlFor="public-address" className="text-sm font-medium">
              {t('providerSetup.publicAddress.label')}
            </Label>
            <p id="public-address-description" className="text-xs text-muted-foreground leading-relaxed">
              {t('settings.publicAddressDescription')}
            </p>
            <p className="text-xs text-muted-foreground leading-relaxed">
              {t('settings.publicAddressChangeHint')}
            </p>
          </div>
          <PublicAddressSetting />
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
  )
}

function SearchSettings() {
  const { t } = useTranslation()
  const { locale } = usePreferences()
  const { notify } = useToast()
  const queryClient = useQueryClient()
  const [busy, setBusy] = useState(false)
  const aiProvidersQuery = useSuspenseQuery(aiProvidersOptions)
  const hydrated = useHydrated()
  const indexStatusQuery = useQuery(indexStatusOptions)
  const embeddingCfg = aiProvidersQuery.data?.find((p) => p.kind === 'embedding')
  const decisionCfg = aiProvidersQuery.data?.find(p => p.kind === 'decision')
  const rerankerCfg = aiProvidersQuery.data?.find((p) => p.kind === 'reranker')
  const indexPct =
    indexStatusQuery.data && indexStatusQuery.data.total > 0
      ? Math.round((indexStatusQuery.data.indexed / indexStatusQuery.data.total) * 100)
      : 0
  return (
    <>
      <Alert variant="info">
        <Sparkles className="size-4" />
        <AlertDescription>{t('settings.aiOptionalNote')}</AlertDescription>
      </Alert>

      {!hydrated || indexStatusQuery.isLoading ? <Skeleton className="h-32 rounded-xl" /> : indexStatusQuery.isLoadingError ? (
        <p role="alert">{t('common.unexpectedError')}</p>
      ) : indexStatusQuery.data && (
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
              loading={busy} disabled={!indexStatusQuery.data.embeddingConfigured}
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

      <AIModelSettings key={embeddingCfg ? `${embeddingCfg.id}:${embeddingCfg.updatedAt}` : 'embedding'} kind="embedding" config={embeddingCfg} />
      <AIModelSettings key={rerankerCfg ? `${rerankerCfg.id}:${rerankerCfg.updatedAt}` : 'reranker'} kind="reranker" config={rerankerCfg} />
      <DecisionModelSettings key={decisionCfg ? `${decisionCfg.id}:${decisionCfg.updatedAt}` : 'decision'} config={decisionCfg} />
    </>
  )
}

function InstanceUsers() {
  const { t } = useTranslation()
  const { locale, timezone } = usePreferences()
  const { notify } = useToast()
  const { data: users } = useSuspenseQuery(usersOptions)
  const [resetting, setResetting] = useState<string | null>(null)
  const [sharedLink, setSharedLink] = useState<string | null>(null)
  async function resetPassword(userId: string) {
    setResetting(userId)
    try {
      const url = await createPasswordResetLink({ data: { userId } })
      setSharedLink(url)
    } catch {
      notify(t('common.unexpectedError'), 'error')
    } finally {
      setResetting(null)
    }
  }

  return (
    <Card className="overflow-hidden p-0">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t('welcome.name')}</TableHead>
            <TableHead>{t('welcome.email')}</TableHead>
            <TableHead>{t('settings.role')}</TableHead>
            <TableHead>{t('common.createdAt')}</TableHead>
            <TableHead className="text-right">{t('common.actions')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {users.map(user => (
            <TableRow key={user.id}>
              <TableCell>{user.name}</TableCell>
              <TableCell>{user.email}</TableCell>
              <TableCell>{t(isAdmin(user.role) ? 'settings.roles.admin' : 'settings.roles.user')}</TableCell>
              <TableCell>{formatDate(user.createdAt, locale, timezone)}</TableCell>
              <TableCell className="text-right">
                <Button variant="outline" size="sm" loading={resetting === user.id} disabled={Boolean(resetting)} onClick={() => void resetPassword(user.id)}>
                  {t('members.resetPassword')}
                </Button>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <SettingsLinkDialog kind="reset" url={sharedLink} onClose={() => setSharedLink(null)} />
    </Card>
  )
}
