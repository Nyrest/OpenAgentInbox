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
  LetterAvatar,
  ProviderBrandIcon,
  StatusPulse,
  TintedIcon,
  type IconTone,
} from '@/components/brand-icons'
import { EmptyState, PageHeader } from '@/components/page-header'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { usePreferences } from '@/lib/preferences'
import { useWorkspace } from '@/lib/workspace'
import { listDomains } from '@/server/domains.functions'
import { listInboxes } from '@/server/inboxes.functions'
import { listMessages } from '@/server/messages.functions'
import { getMailMetrics } from '@/server/metrics.functions'
import { listProviderConnections } from '@/server/providers.functions'

export const Route = createFileRoute('/_app/')({
  component: DashboardPage,
})

function DashboardPage() {
  const { t } = useTranslation()
  const { locale, timezone } = usePreferences()
  const { user, organizationId, isPlatformAdmin } = useWorkspace()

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

  const totals = metricsQuery.data?.totals
  const providers = providersQuery.data ?? []
  const inboxes = inboxesQuery.data ?? []
  const domains = domainsQuery.data ?? []
  const unhealthyProviders = providers.filter((p) => p.health === 'unhealthy')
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
      tone: 'orange' as IconTone,
      label: t('dashboard.checklist.connectProvider'),
    },
    {
      done: inboxes.length > 0,
      to: '/inboxes' as const,
      icon: Mail,
      tone: 'indigo' as IconTone,
      label: t('dashboard.checklist.createInbox'),
    },
    {
      done: domains.length > 0,
      to: '/domains' as const,
      icon: Globe,
      tone: 'cyan' as IconTone,
      label: t('dashboard.checklist.verifyDomain'),
    },
    {
      done: false,
      to: '/developer' as const,
      icon: KeyRound,
      tone: 'violet' as IconTone,
      label: t('dashboard.checklist.connectAgent'),
    },
  ]

  const showChecklist =
    !providersQuery.isLoading &&
    !inboxesQuery.isLoading &&
    (providers.length === 0 || inboxes.length === 0 || domains.length === 0)

  return (
    <div className="mx-auto max-w-6xl px-4 sm:px-6 py-6 space-y-6 animate-page-in" data-route="dashboard">
      <PageHeader
        icon={LayoutDashboard}
        tone="indigo"
        title={t('dashboard.greeting', { name: user.name || user.email })}
        description={t('dashboard.subtitle')}
        badge={
          unhealthyProviders.length === 0 && providers.length > 0 ? (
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
            <Button variant="outline" size="sm" asChild>
              <Link to="/inboxes">
                <Mail className="size-3.5 text-indigo-500" />
                <span>{t('dashboard.createInbox')}</span>
              </Link>
            </Button>
            <Button variant="outline" size="sm" asChild>
              <Link to="/providers">
                <Plug className="size-3.5 text-orange-500" />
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

      {/* Alerts for Provider Issues or Failed Deliveries */}
      {(unhealthyProviders.length > 0 || failedDeliveries > 0) && (
        <div className="space-y-2.5">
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
          tone="indigo"
          accentBar="from-indigo-500 to-violet-500"
          loading={metricsQuery.isLoading}
          className="animate-card-in stagger-1"
        />
        <KpiCard
          title={t('dashboard.stats.inbound')}
          value={totals ? formatNumber(totals.inboundCount, locale) : undefined}
          hint={t('dashboard.stats.last7Days')}
          icon={Inbox}
          tone="cyan"
          accentBar="from-cyan-500 to-blue-500"
          loading={metricsQuery.isLoading}
          className="animate-card-in stagger-2"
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
                icon={TrendingUp}
                tone="emerald"
                accentBar="from-emerald-500 to-teal-500"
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
          tone="violet"
          accentBar="from-violet-500 to-fuchsia-500"
          loading={metricsQuery.isLoading}
          className="animate-card-in stagger-4"
        />
      </div>

      {/* Interactive Getting-Started Checklist */}
      {showChecklist && (
        <Card className="relative overflow-hidden border-primary/25 bg-gradient-to-br from-primary/6 via-card to-cyan-500/5 py-5">
          <CardHeader className="pb-1">
            <div className="flex items-center gap-2">
              <Sparkles className="size-4 text-primary" />
              <CardTitle className="text-base">{t('dashboard.checklist.title')}</CardTitle>
            </div>
            <CardDescription>{t('dashboard.checklist.subtitle')}</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
              {checklistItems.map((step) => (
                <Link
                  key={step.to}
                  to={step.to}
                  className="card-interactive flex items-center gap-3 rounded-xl border bg-card/90 px-3.5 py-3"
                >
                  <TintedIcon icon={step.icon} tone={step.tone} size="sm" />
                  <span className="text-xs font-semibold text-foreground flex-1 leading-snug">
                    {step.label}
                  </span>
                  {step.done ? (
                    <CheckCircle2 className="size-4 shrink-0 text-emerald-500" />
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
              <TintedIcon icon={Inbox} tone="indigo" size="sm" />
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
                <Skeleton className="h-14 w-full rounded-xl" />
                <Skeleton className="h-14 w-full rounded-xl" />
                <Skeleton className="h-14 w-full rounded-xl" />
              </div>
            ) : (messagesQuery.data?.items.length ?? 0) === 0 ? (
              <EmptyState
                icon={Mail}
                tone="indigo"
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
                      className="flex items-center gap-3 rounded-xl border border-transparent hover:border-border/80 hover:bg-muted/45 px-3 py-2.5 transition-all"
                    >
                      <LetterAvatar text={msg.fromName || msg.fromAddress} size="sm" />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          {!msg.readAt && <span className="size-2 rounded-full bg-primary shrink-0" />}
                          <span className={`text-sm truncate ${!msg.readAt ? 'font-semibold text-foreground' : 'font-medium text-foreground/90'}`}>
                            {msg.subject || t('inbox.noSubject')}
                          </span>
                          <Badge variant={msg.direction === 'inbound' ? 'info' : 'violet'}>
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
            <div className="flex items-center gap-2.5">
              <TintedIcon icon={Plug} tone="orange" size="sm" />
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
                <Skeleton className="h-12 w-full rounded-xl" />
                <Skeleton className="h-12 w-full rounded-xl" />
              </div>
            ) : providers.length === 0 ? (
              <EmptyState
                icon={Plug}
                tone="orange"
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
                  <div className="flex items-center gap-2 rounded-xl border border-emerald-500/25 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">
                    <CheckCircle2 className="size-4 shrink-0" />
                    <span>{t('dashboard.allProvidersHealthy')}</span>
                  </div>
                )}
                <div className="space-y-2">
                  {providers.map((provider) => (
                    <div
                      key={provider.id}
                      className="flex items-center justify-between gap-2.5 rounded-xl border border-border/75 bg-muted/25 px-3 py-2.5"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <ProviderBrandIcon driver={provider.driver} size="sm" />
                        <div className="min-w-0">
                          <p className="text-xs font-semibold truncate">{provider.name}</p>
                          <p className="text-[11px] text-muted-foreground truncate">
                            {t(`providers.${provider.direction === 'inbound' ? 'inboundTab' : 'outboundTab'}`)} ·{' '}
                            {t(`providers.drivers.${provider.driver as 'cloudflare' | 'resend' | 'ses' | 'smtp' | 'imap' | 'pop3'}`)}
                          </p>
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
  accentBar,
  loading,
  className,
}: {
  title: string
  value?: string
  hint: string
  icon: typeof Send
  tone: IconTone
  accentBar: string
  loading: boolean
  className?: string
}) {
  return (
    <Card className={`relative overflow-hidden py-4 gap-2.5 min-w-0 ${className ?? ''}`}>
      <div className={`absolute inset-x-0 top-0 h-0.5 bg-gradient-to-r ${accentBar} opacity-80`} />
      <CardHeader className="flex-row items-center justify-between space-y-0 pb-0">
        <span className="text-xs font-semibold text-muted-foreground truncate">{title}</span>
        <TintedIcon icon={icon} tone={tone} size="sm" />
      </CardHeader>
      <CardContent className="min-w-0">
        {loading ? (
          <Skeleton className="h-8 w-20" />
        ) : (
          <div className="text-2xl sm:text-3xl font-bold tracking-tight tabular-nums">{value ?? '0'}</div>
        )}
        <p className="text-[11px] text-muted-foreground mt-1.5 leading-snug break-words">{hint}</p>
      </CardContent>
    </Card>
  )
}
