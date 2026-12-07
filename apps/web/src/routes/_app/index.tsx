import { formatDate, formatNumber, formatTime } from '@openagentinbox/i18n'
import { useQuery } from '@tanstack/react-query'
import { createFileRoute, Link } from '@tanstack/react-router'
import {
  AlertTriangle,
  ArrowRight,
  BookOpen,
  CheckCircle2,
  Circle,
  Clock,
  Globe,
  Inbox,
  KeyRound,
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
import { listApiKeys } from '@/server/api-keys.functions'
import { listDomains } from '@/server/domains.functions'
import { listInboxes } from '@/server/inboxes.functions'
import { listMessages } from '@/server/messages.functions'
import { getMailMetrics, getWorkerStatus } from '@/server/metrics.functions'
import { listProviderConnections } from '@/server/providers.functions'

export const Route = createFileRoute('/_app/')({
  component: DashboardPage,
})

function DashboardPage() {
  const { t } = useTranslation()
  const { locale, timezone } = usePreferences()
  const { organizationId, activeOrganization, isPlatformAdmin, openCreateWorkspace } = useWorkspace()
  const canManageKeys = activeOrganization?.role === 'owner' || activeOrganization?.role === 'admin'

  const workerQuery = useQuery({
    queryKey: ['worker-status'],
    queryFn: () => getWorkerStatus(),
    enabled: isPlatformAdmin,
    refetchInterval: 30_000,
  })
  const workerMissing = isPlatformAdmin && workerQuery.data === 'missing'

  const metricsQuery = useQuery({
    queryKey: ['metrics', organizationId, '7d'],
    enabled: Boolean(organizationId),
    queryFn: () => getMailMetrics({ data: { organizationId: organizationId!, query: { period: '7d' }, summaryOnly: true } }),
  })

  const messagesQuery = useQuery({
    queryKey: ['messages', 'recent', organizationId],
    enabled: Boolean(organizationId),
    queryFn: () => listMessages({ data: { organizationId: organizationId!, limit: 8 } }),
  })

  const providersQuery = useQuery({
    queryKey: ['providers', organizationId],
    enabled: Boolean(organizationId),
    queryFn: () => listProviderConnections({ data: { organizationId: organizationId! } }),
  })

  const inboxesQuery = useQuery({
    queryKey: ['inboxes', organizationId],
    enabled: Boolean(organizationId),
    queryFn: () => listInboxes({ data: { organizationId: organizationId! } }),
  })

  const domainsQuery = useQuery({
    queryKey: ['domains', organizationId],
    enabled: Boolean(organizationId),
    queryFn: () => listDomains({ data: { organizationId: organizationId! } }),
  })

  const keysQuery = useQuery({
    queryKey: ['api-keys', organizationId],
    enabled: Boolean(organizationId) && canManageKeys,
    queryFn: () => listApiKeys({ data: { organizationId: organizationId! } }),
  })

  const totals = metricsQuery.data?.totals
  const providers = providersQuery.data ?? []
  const inboxes = inboxesQuery.data ?? []
  const domains = domainsQuery.data ?? []
  const unhealthyProviders = providers.filter((p) => p.health === 'unhealthy')
  const allProvidersHealthy = providers.length > 0 && providers.every((provider) => provider.health === 'healthy')
  const failedDeliveries = (totals?.bouncedCount ?? 0) + (totals?.failedCount ?? 0)

  const deliveryRateDisplay =
    totals?.deliveryRate !== null && totals?.deliveryRate !== undefined
      ? formatNumber(totals.deliveryRate, locale, { style: 'percent', maximumFractionDigits: 1 })
      : t('common.notAvailable')

  const checklistItems = [
    {
      done: providers.length > 0,
      to: '/providers' as const,
      icon: Plug,
      tone: 'neutral' as IconTone,
      label: t('dashboard.checklist.connectProvider'),
    },
    {
      done: inboxes.length > 0,
      to: '/inboxes' as const,
      icon: Mail,
      tone: 'neutral' as IconTone,
      label: t('dashboard.checklist.createInbox'),
    },
    {
      done: domains.length > 0,
      to: '/domains' as const,
      icon: Globe,
      tone: 'neutral' as IconTone,
      label: t('dashboard.checklist.verifyDomain'),
    },
    ...(canManageKeys && keysQuery.isSuccess ? [{
      done: keysQuery.data.some((key) => key.enabled && (!key.expiresAt || new Date(key.expiresAt).getTime() > Date.now())),
      to: '/developer' as const,
      icon: KeyRound,
      tone: 'neutral' as const,
      label: t('dashboard.checklist.connectAgent'),
    }] : []),
  ]

  const showChecklist =
    !providersQuery.isLoading &&
    !inboxesQuery.isLoading &&
    !domainsQuery.isLoading &&
    !keysQuery.isLoading &&
    checklistItems.some((step) => !step.done)

  return (
    <div className="workspace-page animate-page-in" data-route="dashboard">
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
            <Button size="sm" asChild>
              <Link to="/inbox" search={{ compose: true }}>
                <PenSquare className="size-3.5" />
                <span>{t('dashboard.composeEmail')}</span>
              </Link>
            </Button>
            {organizationId ? (
              <Button variant="outline" size="sm" asChild>
                <Link to="/inboxes">
                  <Mail className="size-3.5" />
                  <span>{t('dashboard.createInbox')}</span>
                </Link>
              </Button>
            ) : (
              <Button variant="outline" size="sm" onClick={openCreateWorkspace}>
                <Mail className="size-3.5" />
                <span>{t('common.createWorkspace')}</span>
              </Button>
            )}
            <Button variant="outline" size="sm" asChild>
              <Link to="/providers">
                <Plug className="size-3.5" />
                <span>{t('dashboard.addProvider')}</span>
              </Link>
            </Button>
            {isPlatformAdmin && (
              <Button variant="ghost" size="sm" asChild>
                <Link to="/setup">
                  <BookOpen className="size-3.5" />
                  <span>{t('dashboard.openSetup')}</span>
                </Link>
              </Button>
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
      {showChecklist && (
        <Card>
          <CardHeader>
            <div className="flex items-center gap-2">
              <Sparkles className="size-4 text-primary" />
              <CardTitle>{t('dashboard.checklist.title')}</CardTitle>
            </div>
            <CardDescription>{t('dashboard.checklist.subtitle')}</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
              {checklistItems.map((step) => (
                <Link
                  key={step.to}
                  to={step.to}
                  className="flex items-center gap-3 rounded-xl border border-border/75 bg-muted/25 px-3.5 py-2.5 transition-colors hover:bg-muted/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  <TintedIcon icon={step.icon} tone={step.done ? 'success' : step.tone} size="sm" />
                  <span className="text-xs font-medium text-foreground flex-1 leading-snug">
                    {step.label}
                  </span>
                  {step.done ? (
                    <CheckCircle2 className="size-4 shrink-0 text-success" />
                  ) : (
                    <Circle className="size-4 shrink-0 text-muted-foreground/40" />
                  )}
                </Link>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      {/* Main Content Grid */}
      <div className="grid gap-6 lg:grid-cols-12">
        {/* Recent Messages */}
        <Card className="lg:col-span-8">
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
            {messagesQuery.isLoading ? (
              <div className="space-y-2.5">
                <Skeleton className="h-14 w-full rounded-lg" />
                <Skeleton className="h-14 w-full rounded-lg" />
                <Skeleton className="h-14 w-full rounded-lg" />
              </div>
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
                  return (
                    <Link
                      key={msg.id}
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
        <Card className="lg:col-span-4">
          <CardHeader className="flex-row items-center justify-between space-y-0">
            <div className="flex items-center gap-2.5">
              <TintedIcon icon={Plug} tone="neutral" size="sm" />
              <div>
                <CardTitle>{t('dashboard.providerHealth')}</CardTitle>
                <CardDescription>{t('nav.providers')}</CardDescription>
              </div>
            </div>
            <Button variant="ghost" size="sm" asChild>
              <Link to="/providers">{t('common.edit')}</Link>
            </Button>
          </CardHeader>
          <CardContent className="space-y-3">
            {providersQuery.isLoading ? (
              <div className="space-y-2.5">
                <Skeleton className="h-12 w-full rounded-lg" />
                <Skeleton className="h-12 w-full rounded-lg" />
              </div>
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
