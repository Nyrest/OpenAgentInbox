import { formatDate, formatNumber, formatTime } from '@openagentinbox/i18n'
import { useQuery } from '@tanstack/react-query'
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
import { listDomains } from '@/server/domains.functions'
import { listInboxes } from '@/server/inboxes.functions'
import { getMailMetrics } from '@/server/metrics.functions'
import { listProviderConnections } from '@/server/providers.functions'

export const Route = createFileRoute('/_app/metrics')({
  component: MetricsPage,
})

type PeriodRange = '24h' | '7d' | '30d' | '90d' | 'custom'

const HAIRLINE_BY_TONE: Record<IconTone, string> = {
  indigo: 'from-indigo-500/85 via-violet-500/70 to-transparent',
  emerald: 'from-emerald-500/85 via-teal-500/70 to-transparent',
  cyan: 'from-cyan-500/85 via-sky-500/70 to-transparent',
  amber: 'from-amber-500/85 via-orange-500/70 to-transparent',
  rose: 'from-rose-500/85 via-pink-500/70 to-transparent',
  violet: 'from-violet-500/85 via-purple-500/70 to-transparent',
  orange: 'from-orange-500/85 via-amber-500/70 to-transparent',
  slate: 'from-slate-400/70 via-slate-400/40 to-transparent',
}

function MetricsPage() {
  const { t } = useTranslation()
  const { locale, timezone } = usePreferences()
  const { organizationId } = useWorkspace()

  const [period, setPeriod] = useState<PeriodRange>('7d')
  const [customFrom, setCustomFrom] = useState('')
  const [customTo, setCustomTo] = useState('')
  const [inboxId, setInboxId] = useState('all')
  const [domainId, setDomainId] = useState('all')
  const [providerId, setProviderId] = useState('all')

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
  const providersQuery = useQuery({
    queryKey: ['providers', organizationId],
    enabled: Boolean(organizationId),
    queryFn: () => listProviderConnections({ data: { organizationId: organizationId! } }),
  })

  const customValid =
    period !== 'custom' || (Boolean(customFrom) && Boolean(customTo) && Date.parse(customFrom) < Date.parse(customTo))

  const metricsQuery = useQuery({
    queryKey: ['metrics', organizationId, period, customFrom, customTo, inboxId, domainId, providerId],
    enabled: Boolean(organizationId) && customValid,
    queryFn: () =>
      getMailMetrics({
        data: {
          organizationId: organizationId!,
          query: {
            period,
            ...(period === 'custom'
              ? { from: new Date(customFrom).toISOString(), to: new Date(customTo).toISOString() }
              : {}),
            ...(inboxId !== 'all' ? { inboxId } : {}),
            ...(domainId !== 'all' ? { domainId } : {}),
            ...(providerId !== 'all' ? { providerId } : {}),
          },
        },
      }),
  })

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
    <div className="mx-auto max-w-6xl px-4 sm:px-6 py-6 space-y-6 animate-page-in" data-route="metrics">
      <PageHeader
        icon={BarChart3}
        tone="emerald"
        title={t('metrics.title')}
        description={t('metrics.subtitle')}
        badge={
          data?.dataFreshness ? (
            <StatusPulse
              tone="healthy"
              label={t('metrics.dataFreshness', {
                time: `${formatDate(new Date(data.dataFreshness), locale, timezone, { month: 'short', day: 'numeric' })} ${formatTime(new Date(data.dataFreshness), locale, timezone)}`,
              })}
            />
          ) : null
        }
      />

      {/* Elevated Filter Bar */}
      <div className="rounded-xl border border-border/80 bg-card/85 p-2.5 shadow-2xs flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex flex-wrap rounded-lg border border-border/70 bg-muted/50 p-1 gap-0.5">
            {(['24h', '7d', '30d', '90d', 'custom'] as PeriodRange[]).map((range) => {
              const active = period === range
              return (
                <button
                  key={range}
                  type="button"
                  onClick={() => setPeriod(range)}
                  className={cn(
                    'h-7 px-2.5 rounded-md text-xs font-medium transition-all cursor-pointer',
                    active
                      ? 'bg-primary text-primary-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground hover:bg-background/60',
                  )}
                >
                  {t(`metrics.ranges.${range}`)}
                </button>
              )
            })}
          </div>

          {period === 'custom' && (
            <div className="flex flex-wrap items-center gap-2">
              <Input
                type="datetime-local"
                value={customFrom}
                onChange={(e) => setCustomFrom(e.target.value)}
                className="h-8 w-44 text-xs"
                aria-label={t('metrics.fromDate')}
              />
              <Input
                type="datetime-local"
                value={customTo}
                onChange={(e) => setCustomTo(e.target.value)}
                className="h-8 w-44 text-xs"
                aria-label={t('metrics.toDate')}
              />
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Select value={inboxId} onValueChange={setInboxId}>
            <SelectTrigger className="h-8 w-44 text-xs bg-background/70">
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

          <Select value={domainId} onValueChange={setDomainId}>
            <SelectTrigger className="h-8 w-40 text-xs bg-background/70">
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

          <Select value={providerId} onValueChange={setProviderId}>
            <SelectTrigger className="h-8 w-44 text-xs bg-background/70">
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
        </div>
      </div>

      {/* Overview Metric Cards */}
      {metricsQuery.isLoading ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {Array.from({ length: 7 }).map((_, idx) => (
            <Skeleton key={idx} className={cn('h-32 w-full rounded-xl', idx === 6 && 'sm:col-span-2')} />
          ))}
        </div>
      ) : totals ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <MetricCard
            icon={Send}
            tone="indigo"
            stagger="stagger-1"
            label={t('metrics.cards.uniqueOutbound')}
            value={formatNumber(totals.uniqueOutboundMessages, locale)}
            sub={`${t('metrics.cards.totalRecipients')}: ${formatNumber(totals.totalRecipients, locale)} · ${t('metrics.cards.submissionAttempts')}: ${formatNumber(totals.submissionAttempts, locale)}`}
            delta={prev ? buildDelta(totals.uniqueOutboundMessages, prev.uniqueOutboundMessages) : undefined}
            vsLabel={t('metrics.vsPrevious')}
          />
          <MetricCard
            icon={CheckCircle2}
            tone="emerald"
            stagger="stagger-2"
            label={t('metrics.cards.accepted')}
            value={formatNumber(totals.acceptedCount, locale)}
            sub={`${t('metrics.cards.delivered')}: ${formatNumber(totals.deliveredCount, locale)}`}
            delta={prev ? buildDelta(totals.acceptedCount, prev.acceptedCount) : undefined}
            vsLabel={t('metrics.vsPrevious')}
          />
          <MetricCard
            icon={TrendingUp}
            tone="cyan"
            stagger="stagger-3"
            label={t('metrics.cards.deliveryRate')}
            value={pct(totals.deliveryRate)}
            sub={`${t('metrics.cards.bounced')}: ${formatNumber(totals.bouncedCount, locale)} (${pct(bounceRate)})`}
            tooltip={totals.deliveryRate === null ? t('metrics.unavailableTooltip') : undefined}
          />
          <MetricCard
            icon={ShieldAlert}
            tone="rose"
            stagger="stagger-4"
            label={t('metrics.cards.complaintRate')}
            value={pct(totals.complaintRate)}
            sub={`${t('metrics.cards.complained')}: ${formatNumber(totals.complainedCount, locale)}`}
            tooltip={totals.complaintRate === null ? t('metrics.unavailableTooltip') : undefined}
          />
          <MetricCard
            icon={Inbox}
            tone="violet"
            stagger="stagger-1"
            label={t('metrics.cards.inbound')}
            value={formatNumber(totals.inboundCount, locale)}
            delta={prev ? buildDelta(totals.inboundCount, prev.inboundCount) : undefined}
            vsLabel={t('metrics.vsPrevious')}
          />
          <MetricCard
            icon={Clock}
            tone="amber"
            stagger="stagger-2"
            label={t('metrics.cards.scheduledQueued')}
            value={formatNumber(totals.scheduledCount + totals.queuedCount, locale)}
          />
          <MetricCard
            icon={AlertTriangle}
            tone="orange"
            stagger="stagger-3"
            label={t('metrics.cards.deferredFailedUnknown')}
            value={`${formatNumber(totals.deferredCount, locale)} / ${formatNumber(totals.failedCount, locale)} / ${formatNumber(totals.unknownCount, locale)}`}
            className="sm:col-span-2"
          />
        </div>
      ) : null}

      <Alert className="border-indigo-500/20 bg-indigo-500/[0.04]">
        <Info className="size-4 text-indigo-600 dark:text-indigo-300" />
        <AlertDescription className="text-xs leading-relaxed">{t('metrics.accuracyNote')}</AlertDescription>
      </Alert>

      {/* Time-Series Volume Chart */}
      <Card className="overflow-hidden">
        <CardHeader className="flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b border-border/60 bg-muted/20 pb-4">
          <div className="min-w-0">
            <CardTitle className="text-base">{t('metrics.volumeChartTitle')}</CardTitle>
            <CardDescription>{t('metrics.volumeChartSubtitle')}</CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-[11px]">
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
                    <stop offset="5%" stopColor="var(--chart-1)" stopOpacity={0.34} />
                    <stop offset="95%" stopColor="var(--chart-1)" stopOpacity={0.0} />
                  </linearGradient>
                  <linearGradient id="gradDelivered" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="var(--chart-2)" stopOpacity={0.32} />
                    <stop offset="95%" stopColor="var(--chart-2)" stopOpacity={0.0} />
                  </linearGradient>
                  <linearGradient id="gradInbound" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="var(--chart-4)" stopOpacity={0.28} />
                    <stop offset="95%" stopColor="var(--chart-4)" stopOpacity={0.0} />
                  </linearGradient>
                  <linearGradient id="gradBounced" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="var(--chart-3)" stopOpacity={0.3} />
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
                    borderRadius: '0.75rem',
                    fontSize: '0.75rem',
                    boxShadow: '0 10px 25px -5px rgb(0 0 0 / 0.25)',
                  }}
                />
                <Area
                  type="monotone"
                  dataKey="accepted"
                  name={t('metrics.cards.accepted')}
                  stroke="var(--chart-1)"
                  fill="url(#gradAccepted)"
                  strokeWidth={2.25}
                  activeDot={{ r: 5, strokeWidth: 2, stroke: 'var(--card)' }}
                />
                <Area
                  type="monotone"
                  dataKey="delivered"
                  name={t('metrics.cards.delivered')}
                  stroke="var(--chart-2)"
                  fill="url(#gradDelivered)"
                  strokeWidth={2.25}
                  activeDot={{ r: 5, strokeWidth: 2, stroke: 'var(--card)' }}
                />
                <Area
                  type="monotone"
                  dataKey="inbound"
                  name={t('metrics.cards.inbound')}
                  stroke="var(--chart-4)"
                  fill="url(#gradInbound)"
                  strokeWidth={2.25}
                  activeDot={{ r: 5, strokeWidth: 2, stroke: 'var(--card)' }}
                />
                <Area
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
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base">{t('metrics.breakdownsTitle')}</CardTitle>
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
    <span className="inline-flex items-center gap-1.5 rounded-full border border-border/70 bg-background/80 px-2.5 py-0.5 text-[11px] font-medium text-foreground">
      <span className="size-2 rounded-full shrink-0" style={{ backgroundColor: color }} />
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
    <Card className={cn('relative overflow-hidden py-4 gap-2 min-w-0 animate-card-in', stagger, className)}>
      <div className={cn('pointer-events-none absolute inset-x-0 top-0 h-[2.5px] bg-gradient-to-r', HAIRLINE_BY_TONE[tone])} />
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
                className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-colors shrink-0 cursor-help"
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
          <span className="text-2xl font-bold tracking-tight tabular-nums">{value}</span>
          {delta && vsLabel && (
            <span
              className={cn(
                'inline-flex items-center gap-0.5 rounded-full px-2 py-0.5 text-[10px] font-semibold tabular-nums',
                delta.diff > 0
                  ? 'bg-emerald-500/12 text-emerald-700 dark:bg-emerald-500/18 dark:text-emerald-300'
                  : delta.diff < 0
                    ? 'bg-rose-500/12 text-rose-700 dark:bg-rose-500/18 dark:text-rose-300'
                    : 'bg-muted text-muted-foreground',
              )}
              title={`${delta.label} ${vsLabel}`}
            >
              {delta.diff > 0 && <ArrowUpRight className="size-3" />}
              {delta.diff < 0 && <ArrowDownRight className="size-3" />}
              <span>{delta.label}</span>
            </span>
          )}
        </div>
        {sub && <p className="text-[11px] text-muted-foreground leading-snug break-words">{sub}</p>}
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
            <TableRow key={row.key} className="hover:bg-accent/40 transition-colors">
              <TableCell className="font-medium">
                <div className="flex items-center gap-2.5">
                  {kind === 'provider' && row.badge ? (
                    <ProviderBrandIcon driver={row.badge} size="sm" />
                  ) : kind === 'inbox' ? (
                    <LetterAvatar text={row.label} size="xs" />
                  ) : (
                    <TintedIcon icon={Globe} tone="cyan" size="sm" />
                  )}
                  <span className="truncate max-w-52 font-medium">{row.label}</span>
                  {row.badge && (
                    <Badge variant="secondary" className="text-[10px] font-mono">
                      {row.badge}
                    </Badge>
                  )}
                </div>
              </TableCell>
              <TableCell className="text-right tabular-nums">{formatNumber(row.totals.uniqueOutboundMessages, locale)}</TableCell>
              <TableCell className="text-right tabular-nums">{formatNumber(row.totals.acceptedCount, locale)}</TableCell>
              <TableCell className="text-right tabular-nums font-medium text-emerald-600 dark:text-emerald-300">
                {formatNumber(row.totals.deliveredCount, locale)}
              </TableCell>
              <TableCell className="text-right tabular-nums text-rose-600 dark:text-rose-300">
                {formatNumber(row.totals.bouncedCount, locale)}
              </TableCell>
              <TableCell className="text-right tabular-nums">
                {ratePct !== null ? (
                  <div className="inline-flex items-center justify-end gap-2">
                    <div className="hidden sm:block h-1.5 w-14 rounded-full bg-muted overflow-hidden">
                      <div
                        className={cn(
                          'h-full rounded-full transition-all',
                          ratePct >= 95 ? 'bg-emerald-500' : ratePct >= 80 ? 'bg-amber-500' : 'bg-rose-500',
                        )}
                        style={{ width: `${ratePct}%` }}
                      />
                    </div>
                    <span className="font-medium">{pct(rate)}</span>
                  </div>
                ) : (
                  <Badge variant="outline" className="text-[10px] text-muted-foreground">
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
