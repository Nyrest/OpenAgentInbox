import { formatDate, formatNumber, formatTime } from '@openagentinbox/i18n'
import { useQuery } from '@tanstack/react-query'
import { createFileRoute, Link } from '@tanstack/react-router'
import {
  AlertTriangle,
  ArrowRight,
  BookOpen,
  CheckCircle2,
  Clock,
  Inbox,
  Mail,
  PenSquare,
  Plug,
  Send,
  TrendingUp,
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { EmptyState, PageHeader } from '@/components/page-header'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { usePreferences } from '@/lib/preferences'
import { useWorkspace } from '@/lib/workspace'
import { listMessages } from '@/server/messages.functions'
import { getMailMetrics } from '@/server/metrics.functions'
import { listProviderConnections } from '@/server/providers.functions'

export const Route = createFileRoute('/_app/')({
  component: DashboardPage,
})

function DashboardPage() {
  const { t } = useTranslation()
  const { locale, timezone } = usePreferences()
  const { organizationId, isPlatformAdmin } = useWorkspace()

  const metricsQuery = useQuery({
    queryKey: ['metrics', organizationId, '7d'],
    enabled: Boolean(organizationId),
    queryFn: () => getMailMetrics({ data: { organizationId: organizationId!, query: { period: '7d' } } }),
  })

  const messagesQuery = useQuery({
    queryKey: ['messages', 'recent'],
    queryFn: () => listMessages({ data: { limit: 8 } }),
  })

  const providersQuery = useQuery({
    queryKey: ['providers', organizationId],
    enabled: Boolean(organizationId),
    queryFn: () => listProviderConnections({ data: { organizationId: organizationId! } }),
  })

  const totals = metricsQuery.data?.totals
  const providers = providersQuery.data ?? []
  const unhealthyProviders = providers.filter((p) => p.health === 'unhealthy')
  const failedDeliveries = (totals?.bouncedCount ?? 0) + (totals?.failedCount ?? 0)

  const deliveryRateDisplay =
    totals?.deliveryRate !== null && totals?.deliveryRate !== undefined
      ? formatNumber(totals.deliveryRate, locale, { style: 'percent', maximumFractionDigits: 1 })
      : t('common.notAvailable')

  return (
    <div className="mx-auto max-w-6xl px-4 sm:px-6 py-6 space-y-6" data-route="dashboard">
      <PageHeader
        title={t('dashboard.title')}
        description={t('dashboard.subtitle')}
        actions={
          <>
            <Button size="sm" asChild>
              <Link to="/inbox" search={{ compose: true }}>
                <PenSquare className="size-3.5" />
                <span>{t('dashboard.composeEmail')}</span>
              </Link>
            </Button>
            <Button variant="outline" size="sm" asChild>
              <Link to="/inboxes">{t('dashboard.createInbox')}</Link>
            </Button>
            <Button variant="outline" size="sm" asChild>
              <Link to="/providers">{t('dashboard.addProvider')}</Link>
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

      {/* Alerts for Provider Issues or Failed Deliveries */}
      {(unhealthyProviders.length > 0 || failedDeliveries > 0) && (
        <div className="space-y-2.5">
          {unhealthyProviders.length > 0 && (
            <Alert variant="warning">
              <AlertTriangle className="size-4" />
              <AlertTitle>{t('dashboard.providerHealth')}</AlertTitle>
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>{t('dashboard.providerIssueWarning', { count: unhealthyProviders.length })}</span>
                <Link to="/providers" className="font-medium underline underline-offset-4">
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
                <Link to="/metrics" className="font-medium underline underline-offset-4">
                  {t('nav.metrics')}
                </Link>
              </AlertDescription>
            </Alert>
          )}
        </div>
      )}

      {/* KPI Grid */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <KpiCard
          title={t('dashboard.stats.outbound')}
          value={totals ? formatNumber(totals.uniqueOutboundMessages, locale) : undefined}
          hint={t('dashboard.stats.last7Days')}
          icon={<Send className="size-4 text-muted-foreground" />}
          loading={metricsQuery.isLoading}
        />
        <KpiCard
          title={t('dashboard.stats.inbound')}
          value={totals ? formatNumber(totals.inboundCount, locale) : undefined}
          hint={t('dashboard.stats.last7Days')}
          icon={<Inbox className="size-4 text-muted-foreground" />}
          loading={metricsQuery.isLoading}
        />
        <Tooltip>
          <TooltipTrigger asChild>
            <div className="min-w-0">
              <KpiCard
                title={t('dashboard.stats.deliveryRate')}
                value={totals ? deliveryRateDisplay : undefined}
                hint={
                  totals?.deliveryRate !== null && totals?.deliveryRate !== undefined
                    ? t('dashboard.stats.knownOutcomes')
                    : t('dashboard.stats.deliveryUnavailable')
                }
                icon={<TrendingUp className="size-4 text-muted-foreground" />}
                loading={metricsQuery.isLoading}
              />
            </div>
          </TooltipTrigger>
          <TooltipContent>{t('metrics.accuracyNote')}</TooltipContent>
        </Tooltip>
        <KpiCard
          title={t('dashboard.stats.scheduled')}
          value={totals ? formatNumber(totals.scheduledCount + totals.queuedCount, locale) : undefined}
          hint={t('dashboard.stats.last7Days')}
          icon={<Clock className="size-4 text-muted-foreground" />}
          loading={metricsQuery.isLoading}
        />
      </div>

      {/* Main Content Grid */}
      <div className="grid gap-6 lg:grid-cols-12">
        {/* Recent Messages */}
        <Card className="lg:col-span-8">
          <CardHeader className="flex-row items-center justify-between space-y-0">
            <div>
              <CardTitle>{t('dashboard.recentMessages')}</CardTitle>
              <CardDescription>{t('nav.inbox')}</CardDescription>
            </div>
            <Button variant="ghost" size="sm" asChild>
              <Link to="/inbox">
                <span>{t('dashboard.viewAllMessages')}</span>
                <ArrowRight className="size-3.5" />
              </Link>
            </Button>
          </CardHeader>
          <CardContent>
            {messagesQuery.isLoading ? (
              <div className="space-y-3">
                <Skeleton className="h-12 w-full" />
                <Skeleton className="h-12 w-full" />
                <Skeleton className="h-12 w-full" />
              </div>
            ) : (messagesQuery.data?.items.length ?? 0) === 0 ? (
              <EmptyState
                icon={Mail}
                title={t('inbox.noMessages')}
                description={t('dashboard.noRecentMessages')}
              />
            ) : (
              <div className="divide-y rounded-md border">
                {messagesQuery.data!.items.map((msg) => {
                  const when = new Date(msg.messageAt)
                  return (
                    <Link
                      key={msg.id}
                      to="/inbox"
                      search={{ inboxId: msg.inboxId, messageId: msg.id }}
                      className="flex items-center justify-between gap-3 px-3.5 py-2.5 hover:bg-muted/40 transition-colors"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className={`text-sm truncate ${!msg.readAt ? 'font-semibold' : 'font-medium'}`}>
                            {msg.subject || t('inbox.noSubject')}
                          </span>
                          <Badge variant={msg.direction === 'inbound' ? 'secondary' : 'outline'} className="text-[10px]">
                            {t(`inbox.direction.${msg.direction}`)}
                          </Badge>
                        </div>
                        <p className="text-xs text-muted-foreground truncate mt-0.5">
                          {msg.fromName ? `${msg.fromName} <${msg.fromAddress}>` : msg.fromAddress}
                        </p>
                      </div>
                      <span className="text-[11px] text-muted-foreground tabular-nums shrink-0">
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
            <div>
              <CardTitle>{t('dashboard.providerHealth')}</CardTitle>
              <CardDescription>{t('nav.providers')}</CardDescription>
            </div>
            <Button variant="ghost" size="sm" asChild>
              <Link to="/providers">{t('common.edit')}</Link>
            </Button>
          </CardHeader>
          <CardContent className="space-y-3">
            {providersQuery.isLoading ? (
              <div className="space-y-2.5">
                <Skeleton className="h-11 w-full" />
                <Skeleton className="h-11 w-full" />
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
                {unhealthyProviders.length === 0 && (
                  <div className="flex items-center gap-2 rounded-md border border-emerald-500/25 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">
                    <CheckCircle2 className="size-4 shrink-0" />
                    <span>{t('dashboard.allProvidersHealthy')}</span>
                  </div>
                )}
                <div className="divide-y rounded-md border">
                  {providers.map((provider) => (
                    <div key={provider.id} className="flex items-center justify-between gap-2 px-3 py-2.5">
                      <div className="min-w-0">
                        <p className="text-xs font-medium truncate">{provider.name}</p>
                        <p className="text-[11px] text-muted-foreground">
                          {t(`providers.${provider.direction === 'inbound' ? 'inboundTab' : 'outboundTab'}`)} ·{' '}
                          {t(`providers.drivers.${provider.driver as 'cloudflare' | 'resend' | 'ses' | 'smtp' | 'imap' | 'pop3'}`)}
                        </p>
                      </div>
                      <Badge
                        variant={
                          provider.health === 'healthy'
                            ? 'success'
                            : provider.health === 'unhealthy'
                              ? 'destructive'
                              : 'secondary'
                        }
                      >
                        {t(`common.${provider.health}`)}
                      </Badge>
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
  loading,
}: {
  title: string
  value?: string
  hint: string
  icon: React.ReactNode
  loading: boolean
}) {
  return (
    <Card className="py-4 gap-2 min-w-0">
      <CardHeader className="flex-row items-center justify-between space-y-0 pb-0">
        <span className="text-xs font-medium text-muted-foreground truncate">{title}</span>
        {icon}
      </CardHeader>
      <CardContent className="min-w-0">
        {loading ? (
          <Skeleton className="h-7 w-20" />
        ) : (
          <div className="text-2xl font-semibold tracking-tight tabular-nums">{value ?? '0'}</div>
        )}
        <p className="text-[11px] text-muted-foreground mt-1 leading-snug break-words">{hint}</p>
      </CardContent>
    </Card>
  )
}
