import { formatDate, formatNumber, formatTime } from '@openagentinbox/i18n'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute, Link, useHydrated } from '@tanstack/react-router'
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clock,
  Globe,
  Inbox,
  LayoutDashboard,
  Mail,
  PenSquare,
  Plug,
  Send,
  Sparkles,
  TrendingUp,
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import {
  ProviderBrandIcon,
  StatusPulse,
  TintedIcon,
  type IconTone,
} from '@/components/brand-icons'
import { EmailAvatar } from '@/components/email-avatar'
import { EmptyState, PageHeader } from '@/components/page-header'
import { ProviderCapabilityBadges } from '@/components/provider-capability-badges'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { usePreferences } from '@/lib/preferences'
import { useWorkspace } from '@/lib/workspace'
import { InboxEmptyState } from '@/components/inbox-empty-state'
import { MetricsPending } from '@/components/page-pending'
import { activeMcpSubscriptionOptions, apiKeysOptions, grantsOptions } from '@/lib/queries/developer'
import { labelsOptions, messageOptions, messagesOptions } from '@/lib/queries/inbox'
import { verifiedDomainsOptions, inboxesOptions, providersOptions } from '@/lib/queries/mail'
import { overviewOptions, recentMessagesOptions, workerOptions } from '@/lib/queries/overview'
import { canManage, currentWorkspace, isAdmin } from '@/lib/queries/session'
import { hasAgentCredential, workspaceSteps } from '@/lib/workspace-setup'

export const Route = createFileRoute('/_app/')({
  loader: async ({ context: { session, queryClient } }) => {
    if (isAdmin(session.user.role)) void queryClient.prefetchQuery(workerOptions)
    const org = await currentWorkspace(queryClient)
    if (!org) return
    void queryClient.prefetchQuery(recentMessagesOptions(org.id))
    if (canManage(org)) {
      void queryClient.prefetchQuery(providersOptions(org.id))
      void queryClient.prefetchQuery(verifiedDomainsOptions(org.id))
      void queryClient.prefetchQuery(apiKeysOptions(org.id))
      void queryClient.prefetchQuery(grantsOptions)
    }
    await Promise.all([
      queryClient.ensureQueryData(overviewOptions(org.id)),
      queryClient.ensureQueryData(inboxesOptions(org.id)),
    ])
  },
  pendingComponent: MetricsPending,
  component: DashboardPage,
})

function DashboardPage() {
  const { t } = useTranslation()
  const { locale, timezone, loadRemoteImages } = usePreferences()
  const queryClient = useQueryClient()
  const { organizationId, activeOrganization, isPlatformAdmin, openCreateWorkspace } = useWorkspace()
  const manager = canManage(activeOrganization)
  // Secondary requests can finish between SSR and hydration. Keep their
  // initial placeholders stable while the streamed query results arrive.
  const hydrated = useHydrated()
  const workerQuery = useQuery({ ...workerOptions, enabled: isPlatformAdmin })
  const workerMissing = hydrated && isPlatformAdmin && workerQuery.data === 'missing'
  const metricsQuery = useQuery(overviewOptions(organizationId))
  const messagesQuery = useQuery(recentMessagesOptions(organizationId))
  const inboxesQuery = useQuery(inboxesOptions(organizationId))
  const providersQuery = useQuery({ ...providersOptions(organizationId), enabled: manager })
  const domainsQuery = useQuery({ ...verifiedDomainsOptions(organizationId), enabled: manager })
  const keysQuery = useQuery({ ...apiKeysOptions(organizationId), enabled: manager })
  const grantsQuery = useQuery({ ...grantsOptions, enabled: manager })
  const checkMcp = manager && !!keysQuery.data && !!grantsQuery.data && !hasAgentCredential(keysQuery.data, grantsQuery.data)
  const mcpQuery = useQuery({ ...activeMcpSubscriptionOptions(organizationId), enabled: checkMcp })

  const totals = metricsQuery.data?.totals
  const providers = hydrated && manager ? providersQuery.data ?? [] : []
  const inboxes = inboxesQuery.data ?? []
  const verifiedDomains = hydrated ? domainsQuery.data ?? [] : []
  const unhealthyProviders = providers.filter((p) => p.health === 'unhealthy')
  const allProvidersHealthy = providers.length > 0 && providers.every((provider) => provider.health === 'healthy')
  const failedDeliveries = (totals?.bouncedCount ?? 0) + (totals?.failedCount ?? 0)

  const deliveryRateDisplay =
    totals?.deliveryRate !== null && totals?.deliveryRate !== undefined
      ? formatNumber(totals.deliveryRate, locale, { style: 'percent', maximumFractionDigits: 1 })
      : t('common.notAvailable')

  const checklistItems = hydrated && manager && providersQuery.data && domainsQuery.data && inboxesQuery.data && keysQuery.data && grantsQuery.data
    && (!checkMcp || !mcpQuery.isPending)
    ? workspaceSteps({ providers, verifiedDomains, inboxes, keys: keysQuery.data, grants: grantsQuery.data, hasMcpSubscription: mcpQuery.data })
    : []
  const canCompose = activeOrganization?.role !== 'viewer' && inboxes.some(i => i.active)
  const canCreateInbox = verifiedDomains.length > 0

  return (
    <div className="workspace-page" data-route="dashboard">
      <PageHeader
        icon={LayoutDashboard}
        title={t('nav.dashboard')}
        badge={
          allProvidersHealthy ? (
            <StatusPulse tone="healthy" label={t('common.healthy')} />
          ) : undefined
        }
        actions={
          <>
            {canCompose ? (
              <Button size="sm" asChild>
                <Link to="/inbox" search={{ compose: true }}><PenSquare />{t('dashboard.composeEmail')}</Link>
              </Button>
            ) : activeOrganization?.role !== 'viewer' && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span tabIndex={0}>
                    <Button size="sm" disabled><PenSquare />{t('dashboard.composeEmail')}</Button>
                  </span>
                </TooltipTrigger>
                <TooltipContent>{t('inboxes.composeRequiresInbox')}</TooltipContent>
              </Tooltip>
            )}
            {!organizationId && (
              <Button variant="outline" size="sm" onClick={openCreateWorkspace}>{t('common.createWorkspace')}</Button>
            )}
            {manager && (
              <>
                {canCreateInbox ? (
                  <Button variant="outline" size="sm" asChild>
                    <Link to="/inboxes" search={{ create: true }}><Mail />{t('dashboard.createInbox')}</Link>
                  </Button>
                ) : (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span tabIndex={0}>
                        <Button variant="outline" size="sm" disabled><Mail />{t('dashboard.createInbox')}</Button>
                      </span>
                    </TooltipTrigger>
                    <TooltipContent>{t('inboxes.noVerifiedDomain')}</TooltipContent>
                  </Tooltip>
                )}
                <Button variant="outline" size="sm" asChild>
                  <Link to="/domains" search={{ add: true }}><Globe />{t('domains.addDomain')}</Link>
                </Button>
                <Button variant="outline" size="sm" asChild>
                  <Link to="/providers"><Plug />{t('dashboard.addProvider')}</Link>
                </Button>
              </>
            )}
          </>
        }
      />

      {(workerMissing || unhealthyProviders.length > 0 || failedDeliveries > 0) && (
        <div className="space-y-2.5">
          {workerMissing && (
            <Alert variant="warning">
              <AlertTriangle className="size-4" />
              <AlertTitle>{t('dashboard.workerMissingTitle')}</AlertTitle>
              <AlertDescription>{t('dashboard.workerMissingBody')}</AlertDescription>
            </Alert>
          )}
          {unhealthyProviders.length > 0 && (
            <Alert variant="warning">
              <AlertTriangle className="size-4" />
              <AlertTitle>{t('dashboard.providerHealth')}</AlertTitle>
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>{t('dashboard.providerIssueWarning', { count: unhealthyProviders.length })}</span>
                <Link to="/providers" className="font-semibold underline underline-offset-4">
                  {t('nav.providers')}
                </Link>
              </AlertDescription>
            </Alert>
          )}
          {failedDeliveries > 0 && (
            <Alert variant="destructive">
              <AlertTriangle className="size-4" />
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>{t('dashboard.failedDeliveriesWarning', { count: failedDeliveries })}</span>
                <Link to="/metrics" className="font-semibold underline underline-offset-4">
                  {t('nav.metrics')}
                </Link>
              </AlertDescription>
            </Alert>
          )}
        </div>
      )}

      {/* KPI Grid with Stylized Tinted Icons */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <KpiCard
          title={t('dashboard.stats.outbound')}
          value={totals ? formatNumber(totals.uniqueOutboundMessages, locale) : undefined}
          hint={t('dashboard.stats.last7Days')}
          icon={Send}
          tone="primary"
          loading={metricsQuery.isLoading}
          className="animate-card-in stagger-1"
        />
        <KpiCard
          title={t('dashboard.stats.inbound')}
          value={totals ? formatNumber(totals.inboundCount, locale) : undefined}
          hint={t('dashboard.stats.last7Days')}
          icon={Inbox}
          tone="info"
          loading={metricsQuery.isLoading}
          className="animate-card-in stagger-2"
        />
        <Tooltip>
          <TooltipTrigger asChild>
            <div className="min-w-0">
              <KpiCard
                title={t('dashboard.stats.deliveryRate')}
                value={deliveryRateDisplay}
                hint={
                  totals?.deliveryRate !== null && totals?.deliveryRate !== undefined
                    ? t('dashboard.stats.knownOutcomes')
                    : t('dashboard.stats.deliveryUnavailable')
                }
                icon={TrendingUp}
                tone="neutral"
                loading={metricsQuery.isLoading}
                className="animate-card-in stagger-3"
              />
            </div>
          </TooltipTrigger>
          <TooltipContent>{t('metrics.accuracyNote')}</TooltipContent>
        </Tooltip>
        <KpiCard
          title={t('dashboard.stats.scheduled')}
          value={totals ? formatNumber(totals.scheduledCount + totals.queuedCount, locale) : undefined}
          hint={t('dashboard.stats.last7Days')}
          icon={Clock}
          tone="neutral"
          loading={metricsQuery.isLoading}
          className="animate-card-in stagger-4"
        />
      </div>

      {/* Interactive Getting-Started Checklist */}
      {checklistItems.length > 0 && (
        <Card>
          <CardHeader>
            <div className="flex items-center gap-2">
              <Sparkles className="size-4 text-primary" />
              <CardTitle>{t('dashboard.checklist.title')}</CardTitle>
            </div>
            <CardDescription>{t('dashboard.checklist.subtitle')}</CardDescription>
          </CardHeader>
          <CardContent>
            <ol className="space-y-2">
              {checklistItems.map((step, index) => (
                <li
                  key={step.id}
                  aria-current={!step.done && !step.locked ? 'step' : undefined}
                  className="flex flex-wrap items-center gap-3 rounded-xl border border-transparent px-3 py-2.5 text-muted-foreground aria-[current=step]:border-primary/25 aria-[current=step]:bg-accent/40 aria-[current=step]:text-foreground"
                >
                  {step.done ? <CheckCircle2 aria-hidden className="size-6 text-success" /> : (
                    <span className="grid size-6 place-items-center rounded-full border text-xs font-semibold">
                      {formatNumber(index + 1, locale)}
                    </span>
                  )}
                  <div className="flex-1 basis-48 text-sm font-medium">
                    {t(`dashboard.checklist.${step.id}`)}
                    {step.locked && step.reason && (
                      <p className="mt-0.5 text-xs font-normal">{t(`dashboard.checklist.${step.reason}`)}</p>
                    )}
                  </div>
                  {!step.done && (step.locked ? (
                    <Button variant="outline" size="sm" disabled>{t(step.action)}</Button>
                  ) : (
                    <Button size="sm" asChild>
                      <Link
                        to={step.to}
                        search={step.to === '/inboxes' ? { create: true } : {}}
                      >
                        {t(step.action)}<ArrowRight />
                      </Link>
                    </Button>
                  ))}
                </li>
              ))}
            </ol>
          </CardContent>
        </Card>
      )}

      {/* Main Content Grid */}
      <div className="grid gap-6 lg:grid-cols-12">
        {/* Recent Messages */}
        <Card className={manager ? 'lg:col-span-8' : 'lg:col-span-12'}>
          <CardHeader className="flex-row items-center justify-between space-y-0">
            <div className="flex items-center gap-2.5">
              <TintedIcon icon={Inbox} tone="neutral" size="sm" />
              <div>
                <CardTitle>{t('dashboard.recentMessages')}</CardTitle>
                <CardDescription>{t('nav.inboxes')}</CardDescription>
              </div>
            </div>
            <Button variant="ghost" size="sm" asChild>
              <Link to="/inbox">
                <span>{t('inboxes.openUnified')}</span>
                <ArrowRight className="size-3.5" />
              </Link>
            </Button>
          </CardHeader>
          <CardContent>
            {!hydrated || messagesQuery.isLoading || inboxesQuery.isLoading ? (
              <div className="space-y-2.5">
                <Skeleton className="h-14 w-full rounded-lg" />
                <Skeleton className="h-14 w-full rounded-lg" />
                <Skeleton className="h-14 w-full rounded-lg" />
              </div>
            ) : messagesQuery.isLoadingError || inboxesQuery.isLoadingError ? (
              <p role="alert">{t('common.unexpectedError')}</p>
            ) : !inboxes.length ? (
              <InboxEmptyState />
            ) : (messagesQuery.data?.items.length ?? 0) === 0 ? (
              <EmptyState
                icon={Mail}
                title={t('inbox.noMessages')}
                description={t('dashboard.noRecentMessages')}
              />
            ) : (
              <div className="space-y-1.5">
                {messagesQuery.data!.items.map((msg) => {
                  const when = new Date(msg.messageAt)
                  function prefetchMessage() {
                    if (!organizationId) return
                    void queryClient.prefetchInfiniteQuery(messagesOptions({ organizationId, inboxId: msg.inboxId, folder: 'inbox' }))
                    void queryClient.prefetchQuery(messageOptions(msg.inboxId, msg.id, loadRemoteImages))
                    void queryClient.prefetchQuery(labelsOptions(msg.inboxId))
                  }
                  return (
                    <Link
                      key={msg.id}
                      onMouseEnter={prefetchMessage}
                      onFocus={prefetchMessage}
                      to="/inbox"
                      search={{ inboxId: msg.inboxId, messageId: msg.id }}
                      className="flex items-center gap-3 rounded-xl px-3 py-2.5 transition-colors hover:bg-muted/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                    >
                      <EmailAvatar email={msg.fromAddress} text={msg.fromName || msg.fromAddress} size="sm" />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          {!msg.readAt && <span className="size-2 rounded-full bg-primary shrink-0" />}
                          <span className={`text-sm truncate ${!msg.readAt ? 'font-semibold text-foreground' : 'font-medium text-foreground/90'}`}>
                            {msg.subject || t('inbox.noSubject')}
                          </span>
                          <Badge variant={msg.direction === 'inbound' ? 'info' : 'secondary'}>
                            {t(`inbox.direction.${msg.direction}`)}
                          </Badge>
                        </div>
                        <p className="text-xs text-muted-foreground truncate mt-0.5">
                          {msg.fromName ? `${msg.fromName} <${msg.fromAddress}>` : msg.fromAddress}
                        </p>
                      </div>
                      <span className="text-2xs text-muted-foreground tabular-nums shrink-0">
                        {formatDate(when, locale, timezone, { month: 'short', day: 'numeric' })}{' '}
                        {formatTime(when, locale, timezone)}
                      </span>
                    </Link>
                  )
                })}
              </div>
            )}
          </CardContent>
        </Card>

        {/* Provider Health */}
        {manager && (
          <Card className="lg:col-span-4">
            <CardHeader className="flex-row items-center justify-between space-y-0">
              <div className="flex items-center gap-2.5">
                <TintedIcon icon={Plug} tone="neutral" size="sm" />
                <div>
                  <CardTitle>{t('dashboard.providerHealth')}</CardTitle>
                  <CardDescription>{t('nav.providers')}</CardDescription>
                </div>
              </div>
              {providers.length > 0 && (
                <Button variant="ghost" size="sm" asChild>
                  <Link to="/providers">{t('common.edit')}</Link>
                </Button>
              )}
            </CardHeader>
            <CardContent className="space-y-3">
              {!hydrated || providersQuery.isLoading ? (
                <div className="space-y-2.5">
                  <Skeleton className="h-12 w-full rounded-lg" />
                  <Skeleton className="h-12 w-full rounded-lg" />
                </div>
              ) : providersQuery.isLoadingError ? (
                <p role="alert">{t('common.unexpectedError')}</p>
              ) : providers.length === 0 ? (
                <EmptyState
                  icon={Plug}
                  title={t('dashboard.noProviders')}
                  action={
                    <Button variant="outline" size="sm" asChild>
                      <Link to="/providers">{t('dashboard.addProvider')}</Link>
                    </Button>
                  }
                />
              ) : (
                <>
                  {allProvidersHealthy && (
                    <div className="flex items-center gap-2 rounded-lg border border-success-border bg-success-soft px-3 py-2 text-xs text-success-soft-foreground">
                      <CheckCircle2 className="size-4 shrink-0" />
                      <span>{t('dashboard.allProvidersHealthy')}</span>
                    </div>
                  )}
                  <div className="space-y-2">
                    {providers.map((provider) => (
                      <div
                        key={provider.id}
                        className="flex items-center justify-between gap-2.5 rounded-xl border border-border/75 bg-muted/20 px-3.5 py-2.5"
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <ProviderBrandIcon driver={provider.driver} size="sm" />
                          <div className="min-w-0">
                            <p className="text-xs font-medium truncate">{provider.name}</p>
                            <p className="text-2xs text-muted-foreground truncate">
                              {t(`providers.drivers.${provider.driver}`)}
                            </p>
                            <div className="mt-1.5">
                              <ProviderCapabilityBadges capabilities={provider.capabilities} />
                            </div>
                          </div>
                        </div>
                        <StatusPulse
                          tone={
                            provider.health === 'healthy'
                              ? 'healthy'
                              : provider.health === 'unhealthy'
                                ? 'error'
                                : 'neutral'
                          }
                          label={t(`common.${provider.health}`)}
                        />
                      </div>
                    ))}
                  </div>
                </>
              )}
            </CardContent>
          </Card>
        )}
      </div>
    </div>
  )
}

function KpiCard({
  title,
  value,
  hint,
  icon,
  tone,
  loading,
  className,
}: {
  title: string
  value?: string
  hint: string
  icon: typeof Send
  tone: IconTone
  loading: boolean
  className?: string
}) {
  return (
    <Card className={`py-4 gap-2 min-w-0 ${className ?? ''}`}>
      <CardHeader className="flex-row items-center justify-between space-y-0 pb-0">
        <span className="text-xs font-medium text-muted-foreground truncate">{title}</span>
        <TintedIcon icon={icon} tone={tone} size="sm" />
      </CardHeader>
      <CardContent className="min-w-0">
        {loading ? (
          <Skeleton className="h-8 w-20" />
        ) : (
          <div className="text-2xl font-semibold tracking-tight tabular-nums">{value ?? '0'}</div>
        )}
        <p className="text-2xs text-muted-foreground mt-1 break-words">{hint}</p>
      </CardContent>
    </Card>
  )
}
