import { formatDate, formatNumber, formatTime } from '@openagentinbox/i18n'
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import {
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  BarChart3,
  CheckCircle2,
  Clock,
  Globe,
  Inbox,
  Info,
  Plug,
  Send,
  ShieldAlert,
  TrendingUp,
  type LucideIcon,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip as ChartTooltip, XAxis, YAxis } from 'recharts'
import { LetterAvatar, ProviderBrandIcon, StatusPulse, TintedIcon, type IconTone } from '@/components/brand-icons'
import { PageHeader } from '@/components/page-header'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { usePreferences } from '@/lib/preferences'
import { cn } from '@/lib/utils'
import { useWorkspace } from '@/lib/workspace'
import { MetricsPending } from '@/components/page-pending'
import { domainsOptions, inboxesOptions, providersOptions } from '@/lib/queries/mail'
import { metricsOptions, type PeriodRange } from '@/lib/queries/overview'
import { canManage, currentWorkspace } from '@/lib/queries/session'
import type { getMailMetrics } from '@/server/metrics.functions'

export const Route = createFileRoute('/_app/metrics')({
  loader: async ({ context: { queryClient } }) => {
    const org = await currentWorkspace(queryClient)
    if (!org) return
    void queryClient.prefetchQuery(inboxesOptions(org.id))
    if (canManage(org)) {
      void queryClient.prefetchQuery(domainsOptions(org.id))
      void queryClient.prefetchQuery(providersOptions(org.id))
    }
    await queryClient.ensureQueryData(metricsOptions(org.id))
  },
  pendingComponent: MetricsPending,
  component: MetricsPage,
})

function MetricsPage() {
  const { t } = useTranslation()
  const { locale, timezone } = usePreferences()
  const { organizationId, activeOrganization } = useWorkspace()
  const manager = canManage(activeOrganization)

  const [period, setPeriod] = useState<PeriodRange>('7d')
  const [customFrom, setCustomFrom] = useState('')
  const [customTo, setCustomTo] = useState('')
  const [inboxId, setInboxId] = useState('all')
  const [domainId, setDomainId] = useState('all')
  const [providerId, setProviderId] = useState('all')

  const inboxesQuery = useQuery(inboxesOptions(organizationId))
  const domainsQuery = useQuery({ ...domainsOptions(organizationId), enabled: manager })
  const providersQuery = useQuery({ ...providersOptions(organizationId), enabled: manager })
  const queryClient = useQueryClient()
  const options = (range: PeriodRange) => metricsOptions(organizationId, {
    period: range, inboxId, domainId, providerId,
    ...(range === 'custom' && { customFrom, customTo, timezone }),
  })
  function prefetch(range: PeriodRange) {
    const query = options(range)
    if (query.enabled && range !== period) void queryClient.prefetchQuery(query)
  }
  const current = options(period)
  const metricsQuery = useQuery({ ...current, placeholderData: keepPreviousData })
  const resultClass = cn('transition-opacity', metricsQuery.isPlaceholderData && 'opacity-60')
  const incomplete = period === 'custom' && !current.enabled

  const data = metricsQuery.data
  const totals = data?.totals
  const prev = data?.comparison.totals

  const inboxMap = useMemo(() => new Map((inboxesQuery.data ?? []).map((i) => [i.id, i.email])), [inboxesQuery.data])
  const domainMap = useMemo(() => new Map((domainsQuery.data ?? []).map((d) => [d.id, d.name])), [domainsQuery.data])

  const pct = (value: number | null | undefined) =>
    value === null || value === undefined
      ? t('common.notAvailable')
      : formatNumber(value, locale, { style: 'percent', maximumFractionDigits: 1 })

  const bounceRate =
    totals && totals.deliveredCount + totals.bouncedCount > 0
      ? totals.bouncedCount / (totals.deliveredCount + totals.bouncedCount)
      : null

  const chartData = useMemo(() => {
    if (!data) return []
    return data.series.map((point) => {
      const date = new Date(point.start)
      return {
        label:
          data.granularity === 'hour'
            ? formatTime(date, locale, timezone)
            : formatDate(date, locale, timezone, { month: 'short', day: 'numeric' }),
        accepted: point.totals.acceptedCount,
        delivered: point.totals.deliveredCount,
        bounced: point.totals.bouncedCount,
        inbound: point.totals.inboundCount,
      }
    })
  }, [data, locale, timezone])

  const buildDelta = (current: number, previous: number) => {
    const diff = current - previous
    return {
      diff,
      label: diff === 0 ? '0' : `${diff > 0 ? '+' : ''}${formatNumber(diff, locale)}`,
    }
  }

  return (
    <div className="workspace-page" data-route="metrics">
      <PageHeader
        icon={BarChart3}
        title={t('metrics.title')}
        description={t('metrics.subtitle')}
        badge={
          <span className="inline-flex min-h-6 max-w-full basis-full sm:basis-72">
            {data?.dataFreshness && (
              <StatusPulse
                tone="healthy"
                label={t('metrics.dataFreshness', {
                  time: `${formatDate(new Date(data.dataFreshness), locale, timezone, { month: 'short', day: 'numeric' })} ${formatTime(new Date(data.dataFreshness), locale, timezone)}`,
                })}
              />
            )}
          </span>
        }
      />

      {/* Elevated Filter Bar */}
      <div className="rounded-2xl border border-border/80 bg-card card-elevated p-3 flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex flex-wrap rounded-xl border border-border/60 bg-muted/80 p-1 gap-0.5">
            {(['24h', '7d', '30d', '90d', 'custom'] as PeriodRange[]).map((range) => {
              const active = period === range
              return (
                <button
                  key={range}
                  type="button"
                  aria-pressed={active}
                  onMouseEnter={() => prefetch(range)}
                  onFocus={() => prefetch(range)}
                  onClick={() => setPeriod(range)}
                  className={cn(
                    'h-7 px-3 rounded-lg text-xs font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                    active
                      ? 'bg-card text-foreground ring-1 ring-border/75'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {t(`metrics.ranges.${range}`)}
                </button>
              )
            })}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Select value={inboxId} onValueChange={setInboxId}>
            <SelectTrigger className="h-8 w-44 text-xs">
              <Inbox className="size-3.5 text-muted-foreground shrink-0" />
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t('metrics.allInboxes')}</SelectItem>
              {(inboxesQuery.data ?? []).map((i) => (
                <SelectItem key={i.id} value={i.id}>
                  {i.email}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          {manager && (
            <Select value={domainId} onValueChange={setDomainId}>
              <SelectTrigger className="h-8 w-40 text-xs">
                <Globe className="size-3.5 text-muted-foreground shrink-0" />
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t('metrics.allDomains')}</SelectItem>
                {(domainsQuery.data ?? []).map((d) => (
                  <SelectItem key={d.id} value={d.id}>
                    {d.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}

          {manager && (
            <Select value={providerId} onValueChange={setProviderId}>
              <SelectTrigger className="h-8 w-44 text-xs">
                <Plug className="size-3.5 text-muted-foreground shrink-0" />
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t('metrics.allProviders')}</SelectItem>
                {(providersQuery.data ?? []).map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {p.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>

        <div className="flex w-full flex-wrap items-center gap-2">
          <div className="grid w-full grid-cols-2 gap-2 sm:w-auto">
            <Input
              type="datetime-local"
              value={period === 'custom' ? customFrom : ''}
              onChange={event => { setCustomFrom(event.target.value); setPeriod('custom') }}
              className="h-8 min-w-0 px-2 text-xs sm:w-48"
              aria-label={t('metrics.fromDate')}
            />
            <Input
              type="datetime-local"
              value={period === 'custom' ? customTo : ''}
              onChange={event => { setCustomTo(event.target.value); setPeriod('custom') }}
              className="h-8 min-w-0 px-2 text-xs sm:w-48"
              aria-label={t('metrics.toDate')}
            />
          </div>
          <p role="status" className={cn('min-w-0 flex-[1_1_16rem] text-xs text-muted-foreground', !incomplete && 'invisible')}>
            {t('metrics.chooseRange')}
          </p>
        </div>
      </div>

      {metricsQuery.isError && <p role="alert" className="text-sm text-destructive">{t('common.unexpectedError')}</p>}
      {/* Overview Metric Cards */}
      {metricsQuery.isLoading ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {Array.from({ length: 7 }).map((_, idx) => (
            <Skeleton key={idx} className={cn('h-32 w-full rounded-xl', idx === 6 && 'sm:col-span-2')} />
          ))}
        </div>
      ) : totals ? (
        <div aria-busy={metricsQuery.isFetching} className={cn('grid gap-4 sm:grid-cols-2 lg:grid-cols-4', resultClass)}>
          <MetricCard
            icon={Send}
            tone="primary"
            stagger="stagger-1"
            label={t('metrics.cards.uniqueOutbound')}
            value={formatNumber(totals.uniqueOutboundMessages, locale)}
            sub={`${t('metrics.cards.totalRecipients')}: ${formatNumber(totals.totalRecipients, locale)} · ${t('metrics.cards.submissionAttempts')}: ${formatNumber(totals.submissionAttempts, locale)}`}
            delta={prev ? buildDelta(totals.uniqueOutboundMessages, prev.uniqueOutboundMessages) : undefined}
            vsLabel={t('metrics.vsPrevious')}
          />
          <MetricCard
            icon={CheckCircle2}
            tone="primary"
            stagger="stagger-2"
            label={t('metrics.cards.accepted')}
            value={formatNumber(totals.acceptedCount, locale)}
            sub={`${t('metrics.cards.delivered')}: ${formatNumber(totals.deliveredCount, locale)}`}
            delta={prev ? buildDelta(totals.acceptedCount, prev.acceptedCount) : undefined}
            vsLabel={t('metrics.vsPrevious')}
          />
          <MetricCard
            icon={TrendingUp}
            tone="neutral"
            stagger="stagger-3"
            label={t('metrics.cards.deliveryRate')}
            value={pct(totals.deliveryRate)}
            sub={`${t('metrics.cards.bounced')}: ${formatNumber(totals.bouncedCount, locale)} (${pct(bounceRate)})`}
            tooltip={totals.deliveryRate === null ? t('metrics.unavailableTooltip') : undefined}
          />
          <MetricCard
            icon={ShieldAlert}
            tone={totals.complainedCount > 0 ? 'danger' : 'neutral'}
            stagger="stagger-4"
            label={t('metrics.cards.complaintRate')}
            value={pct(totals.complaintRate)}
            sub={`${t('metrics.cards.complained')}: ${formatNumber(totals.complainedCount, locale)}`}
            tooltip={totals.complaintRate === null ? t('metrics.unavailableTooltip') : undefined}
          />
          <MetricCard
            icon={Inbox}
            tone="info"
            stagger="stagger-1"
            label={t('metrics.cards.inbound')}
            value={formatNumber(totals.inboundCount, locale)}
            delta={prev ? buildDelta(totals.inboundCount, prev.inboundCount) : undefined}
            vsLabel={t('metrics.vsPrevious')}
          />
          <MetricCard
            icon={Clock}
            tone="neutral"
            stagger="stagger-2"
            label={t('metrics.cards.scheduledQueued')}
            value={formatNumber(totals.scheduledCount + totals.queuedCount, locale)}
          />
          <MetricCard
            icon={AlertTriangle}
            tone={totals.deferredCount + totals.failedCount + totals.unknownCount > 0 ? 'warning' : 'neutral'}
            stagger="stagger-3"
            label={t('metrics.cards.deferredFailedUnknown')}
            value={`${formatNumber(totals.deferredCount, locale)} / ${formatNumber(totals.failedCount, locale)} / ${formatNumber(totals.unknownCount, locale)}`}
            className="sm:col-span-2"
          />
        </div>
      ) : null}

      <Alert variant="info">
        <Info className="size-4" />
        <AlertDescription>{t('metrics.accuracyNote')}</AlertDescription>
      </Alert>

      {/* Time-Series Volume Chart */}
      <Card aria-busy={metricsQuery.isFetching} className={cn('overflow-hidden', resultClass)}>
        <CardHeader className="flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b pb-4">
          <div className="min-w-0">
            <CardTitle>{t('metrics.volumeChartTitle')}</CardTitle>
            <CardDescription>{t('metrics.volumeChartSubtitle')}</CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <ChartLegendPill color="var(--chart-1)" label={t('metrics.cards.accepted')} />
            <ChartLegendPill color="var(--chart-2)" label={t('metrics.cards.delivered')} />
            <ChartLegendPill color="var(--chart-4)" label={t('metrics.cards.inbound')} />
            <ChartLegendPill color="var(--chart-3)" label={t('metrics.cards.bounced')} />
          </div>
        </CardHeader>
        <CardContent className="pt-5">
          <div className="h-76 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={chartData} margin={{ top: 10, right: 12, left: -12, bottom: 0 }}>
                <defs>
                  <linearGradient id="gradAccepted" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="var(--chart-1)" stopOpacity={0.18} />
                    <stop offset="95%" stopColor="var(--chart-1)" stopOpacity={0.0} />
                  </linearGradient>
                  <linearGradient id="gradDelivered" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="var(--chart-2)" stopOpacity={0.16} />
                    <stop offset="95%" stopColor="var(--chart-2)" stopOpacity={0.0} />
                  </linearGradient>
                  <linearGradient id="gradInbound" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="var(--chart-4)" stopOpacity={0.14} />
                    <stop offset="95%" stopColor="var(--chart-4)" stopOpacity={0.0} />
                  </linearGradient>
                  <linearGradient id="gradBounced" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="var(--chart-3)" stopOpacity={0.14} />
                    <stop offset="95%" stopColor="var(--chart-3)" stopOpacity={0.0} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} opacity={0.7} />
                <XAxis
                  dataKey="label"
                  tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }}
                  tickLine={false}
                  axisLine={false}
                  dy={6}
                />
                <YAxis
                  allowDecimals={false}
                  tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }}
                  tickLine={false}
                  axisLine={false}
                />
                <ChartTooltip
                  contentStyle={{
                    backgroundColor: 'var(--popover)',
                    borderColor: 'var(--border)',
                    borderRadius: 'var(--radius-lg)',
                    color: 'var(--popover-foreground)',
                    fontSize: '0.75rem',
                    boxShadow: '0 4px 12px -2px rgb(0 0 0 / 0.12)',
                  }}
                  labelStyle={{ color: 'var(--muted-foreground)', marginBottom: 4 }}
                />
                <Area
                  isAnimationActive={false}
                  type="monotone"
                  dataKey="accepted"
                  name={t('metrics.cards.accepted')}
                  stroke="var(--chart-1)"
                  fill="url(#gradAccepted)"
                  strokeWidth={2.25}
                  activeDot={{ r: 5, strokeWidth: 2, stroke: 'var(--card)' }}
                />
                <Area
                  isAnimationActive={false}
                  type="monotone"
                  dataKey="delivered"
                  name={t('metrics.cards.delivered')}
                  stroke="var(--chart-2)"
                  fill="url(#gradDelivered)"
                  strokeWidth={2.25}
                  activeDot={{ r: 5, strokeWidth: 2, stroke: 'var(--card)' }}
                />
                <Area
                  isAnimationActive={false}
                  type="monotone"
                  dataKey="inbound"
                  name={t('metrics.cards.inbound')}
                  stroke="var(--chart-4)"
                  fill="url(#gradInbound)"
                  strokeWidth={2.25}
                  activeDot={{ r: 5, strokeWidth: 2, stroke: 'var(--card)' }}
                />
                <Area
                  isAnimationActive={false}
                  type="monotone"
                  dataKey="bounced"
                  name={t('metrics.cards.bounced')}
                  stroke="var(--chart-3)"
                  fill="url(#gradBounced)"
                  strokeWidth={2.25}
                  activeDot={{ r: 5, strokeWidth: 2, stroke: 'var(--card)' }}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </CardContent>
      </Card>

      {/* Breakdowns */}
      {data && (
        <Card aria-busy={metricsQuery.isFetching} className={resultClass}>
          <CardHeader className="pb-3">
            <CardTitle>{t('metrics.breakdownsTitle')}</CardTitle>
          </CardHeader>
          <CardContent>
            <Tabs defaultValue="provider">
              <TabsList>
                <TabsTrigger value="provider" className="gap-1.5">
                  <Plug className="size-3.5" />
                  <span>{t('metrics.tabs.provider')}</span>
                </TabsTrigger>
                <TabsTrigger value="inbox" className="gap-1.5">
                  <Inbox className="size-3.5" />
                  <span>{t('metrics.tabs.inbox')}</span>
                </TabsTrigger>
                <TabsTrigger value="domain" className="gap-1.5">
                  <Globe className="size-3.5" />
                  <span>{t('metrics.tabs.domain')}</span>
                </TabsTrigger>
              </TabsList>

              <TabsContent value="provider">
                <BreakdownTable
                  kind="provider"
                  rows={data.breakdowns.provider.map((row) => ({
                    key: row.id,
                    label: row.provider?.name ?? row.id,
                    badge: row.provider?.driver,
                    totals: row.totals,
                  }))}
                  locale={locale}
                  pct={pct}
                />
              </TabsContent>

              <TabsContent value="inbox">
                <BreakdownTable
                  kind="inbox"
                  rows={data.breakdowns.inbox.map((row) => ({
                    key: row.id,
                    label: inboxMap.get(row.id) ?? row.id,
                    totals: row.totals,
                  }))}
                  locale={locale}
                  pct={pct}
                />
              </TabsContent>

              <TabsContent value="domain">
                <BreakdownTable
                  kind="domain"
                  rows={data.breakdowns.domain.map((row) => ({
                    key: row.id,
                    label: domainMap.get(row.id) ?? row.id,
                    totals: row.totals,
                  }))}
                  locale={locale}
                  pct={pct}
                />
              </TabsContent>
            </Tabs>
          </CardContent>
        </Card>
      )}
    </div>
  )
}

function ChartLegendPill({ color, label }: { color: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-2xs font-medium text-muted-foreground">
      <span aria-hidden="true" className="size-2 rounded-full shrink-0" style={{ backgroundColor: color }} />
      <span>{label}</span>
    </span>
  )
}

function MetricCard({
  icon,
  tone,
  stagger,
  label,
  value,
  sub,
  delta,
  vsLabel,
  tooltip,
  className,
}: {
  icon: LucideIcon
  tone: IconTone
  stagger?: string
  label: string
  value: string
  sub?: string
  delta?: { diff: number; label: string }
  vsLabel?: string
  tooltip?: string
  className?: string
}) {
  return (
    <Card className={cn('py-4 gap-2 min-w-0 animate-card-in', stagger, className)}>
      <CardHeader className="flex-row items-center justify-between gap-2 space-y-0 pb-0 min-w-0">
        <div className="flex items-center gap-2 min-w-0">
          <TintedIcon icon={icon} tone={tone} size="sm" />
          <span className="text-xs font-medium text-muted-foreground leading-snug break-words">{label}</span>
        </div>
        {tooltip && (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label={tooltip}
                className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground transition-colors shrink-0 cursor-help focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Info className="size-3.5" />
              </button>
            </TooltipTrigger>
            <TooltipContent>{tooltip}</TooltipContent>
          </Tooltip>
        )}
      </CardHeader>
      <CardContent className="min-w-0 space-y-1.5">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <span className="text-2xl font-semibold tracking-tight tabular-nums">{value}</span>
          {delta && vsLabel && (
            // Volume changes are not inherently good or bad, so the delta stays neutral.
            <span
              className="inline-flex items-center gap-0.5 rounded-md bg-muted px-1.5 py-0.5 text-2xs font-medium tabular-nums text-muted-foreground"
              title={`${delta.label} ${vsLabel}`}
            >
              {delta.diff > 0 && <ArrowUpRight className="size-3" />}
              {delta.diff < 0 && <ArrowDownRight className="size-3" />}
              <span>{delta.label}</span>
            </span>
          )}
        </div>
        {sub && <p className="text-2xs text-muted-foreground break-words">{sub}</p>}
      </CardContent>
    </Card>
  )
}

function BreakdownTable({
  kind,
  rows,
  locale,
  pct,
}: {
  kind: 'provider' | 'inbox' | 'domain'
  rows: {
    key: string
    label: string
    badge?: string
    totals: Awaited<ReturnType<typeof getMailMetrics>>['totals']
  }[]
  locale: 'en' | 'zh-CN' | 'zh-TW' | 'ja' | 'es'
  pct: (v: number | null | undefined) => string
}) {
  const { t } = useTranslation()
  if (rows.length === 0) {
    return <p className="text-xs text-muted-foreground py-8 text-center">{t('metrics.noBreakdownData')}</p>
  }
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>{t('common.status')}</TableHead>
          <TableHead className="text-right">{t('metrics.cards.uniqueOutbound')}</TableHead>
          <TableHead className="text-right">{t('metrics.cards.accepted')}</TableHead>
          <TableHead className="text-right">{t('metrics.cards.delivered')}</TableHead>
          <TableHead className="text-right">{t('metrics.cards.bounced')}</TableHead>
          <TableHead className="text-right">{t('metrics.cards.deliveryRate')}</TableHead>
          <TableHead className="text-right">{t('metrics.cards.complaintRate')}</TableHead>
          <TableHead className="text-right">{t('metrics.cards.inbound')}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => {
          const rate = row.totals.deliveryRate
          const ratePct = rate !== null && rate !== undefined ? Math.max(0, Math.min(100, rate * 100)) : null
          return (
            <TableRow key={row.key}>
              <TableCell className="font-medium">
                <div className="flex items-center gap-2.5">
                  {kind === 'provider' && row.badge ? (
                    <ProviderBrandIcon driver={row.badge} size="sm" />
                  ) : kind === 'inbox' ? (
                    <LetterAvatar text={row.label} size="xs" />
                  ) : (
                    <TintedIcon icon={Globe} tone="neutral" size="sm" />
                  )}
                  <span className="truncate max-w-52 font-medium">{row.label}</span>
                  {row.badge && (
                    <Badge variant="secondary" className="font-mono">
                      {row.badge}
                    </Badge>
                  )}
                </div>
              </TableCell>
              <TableCell className="text-right tabular-nums">{formatNumber(row.totals.uniqueOutboundMessages, locale)}</TableCell>
              <TableCell className="text-right tabular-nums">{formatNumber(row.totals.acceptedCount, locale)}</TableCell>
              <TableCell className="text-right tabular-nums font-medium text-success-soft-foreground">
                {formatNumber(row.totals.deliveredCount, locale)}
              </TableCell>
              <TableCell className="text-right tabular-nums text-destructive-soft-foreground">
                {formatNumber(row.totals.bouncedCount, locale)}
              </TableCell>
              <TableCell className="text-right tabular-nums">
                {ratePct !== null ? (
                  <div className="inline-flex items-center justify-end gap-2">
                    <div className="hidden sm:block h-1.5 w-14 rounded-full bg-muted overflow-hidden">
                      <div
                        className={cn(
                          'h-full rounded-full',
                          ratePct >= 95 ? 'bg-success' : ratePct >= 80 ? 'bg-warning' : 'bg-destructive',
                        )}
                        style={{ width: `${ratePct}%` }}
                      />
                    </div>
                    <span className="font-medium">{pct(rate)}</span>
                  </div>
                ) : (
                  <Badge variant="outline">
                    {pct(rate)}
                  </Badge>
                )}
              </TableCell>
              <TableCell className="text-right tabular-nums">{pct(row.totals.complaintRate)}</TableCell>
              <TableCell className="text-right tabular-nums">{formatNumber(row.totals.inboundCount, locale)}</TableCell>
            </TableRow>
          )
        })}
      </TableBody>
    </Table>
  )
}
