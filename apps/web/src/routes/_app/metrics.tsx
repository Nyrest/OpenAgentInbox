import { formatDate, formatNumber, formatTime } from '@openagentinbox/i18n'
import { useQuery } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import { Info } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip as ChartTooltip, XAxis, YAxis } from 'recharts'
import { PageHeader } from '@/components/page-header'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { usePreferences } from '@/lib/preferences'
import { useWorkspace } from '@/lib/workspace'
import { listDomains } from '@/server/domains.functions'
import { listInboxes } from '@/server/inboxes.functions'
import { getMailMetrics } from '@/server/metrics.functions'
import { listProviderConnections } from '@/server/providers.functions'

export const Route = createFileRoute('/_app/metrics')({
  component: MetricsPage,
})

type PeriodRange = '24h' | '7d' | '30d' | '90d' | 'custom'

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

  const deltaLabel = (current: number, previous: number) => {
    const diff = current - previous
    if (diff === 0) return '0'
    return `${diff > 0 ? '+' : ''}${formatNumber(diff, locale)}`
  }

  return (
    <div className="mx-auto max-w-6xl px-4 sm:px-6 py-6 space-y-6" data-route="metrics">
      <PageHeader
        title={t('metrics.title')}
        description={t('metrics.subtitle')}
        actions={
          data?.dataFreshness ? (
            <Badge variant="outline" className="text-[11px] font-normal">
              {t('metrics.dataFreshness', {
                time: `${formatDate(new Date(data.dataFreshness), locale, timezone, { month: 'short', day: 'numeric' })} ${formatTime(new Date(data.dataFreshness), locale, timezone)}`,
              })}
            </Badge>
          ) : null
        }
      />

      {/* Filter Bar */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="inline-flex rounded-md border bg-muted/40 p-0.5">
          {(['24h', '7d', '30d', '90d', 'custom'] as PeriodRange[]).map((range) => (
            <Button
              key={range}
              variant={period === range ? 'secondary' : 'ghost'}
              size="sm"
              className="h-7 px-2.5 text-xs"
              onClick={() => setPeriod(range)}
            >
              {t(`metrics.ranges.${range}`)}
            </Button>
          ))}
        </div>

        {period === 'custom' && (
          <div className="flex flex-wrap items-center gap-2">
            <Input
              type="datetime-local"
              value={customFrom}
              onChange={(e) => setCustomFrom(e.target.value)}
              className="h-8 w-48 text-xs"
              aria-label={t('metrics.fromDate')}
            />
            <Input
              type="datetime-local"
              value={customTo}
              onChange={(e) => setCustomTo(e.target.value)}
              className="h-8 w-48 text-xs"
              aria-label={t('metrics.toDate')}
            />
          </div>
        )}

        <Select value={inboxId} onValueChange={setInboxId}>
          <SelectTrigger className="h-8 w-44 text-xs">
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
          <SelectTrigger className="h-8 w-40 text-xs">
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
          <SelectTrigger className="h-8 w-44 text-xs">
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

      {/* Overview Metric Cards */}
      {metricsQuery.isLoading ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {Array.from({ length: 8 }).map((_, idx) => (
            <Skeleton key={idx} className="h-24 w-full" />
          ))}
        </div>
      ) : totals ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <MetricCard
            label={t('metrics.cards.uniqueOutbound')}
            value={formatNumber(totals.uniqueOutboundMessages, locale)}
            sub={`${t('metrics.cards.totalRecipients')}: ${formatNumber(totals.totalRecipients, locale)} · ${t('metrics.cards.submissionAttempts')}: ${formatNumber(totals.submissionAttempts, locale)}`}
            delta={prev ? deltaLabel(totals.uniqueOutboundMessages, prev.uniqueOutboundMessages) : undefined}
            vsLabel={t('metrics.vsPrevious')}
          />
          <MetricCard
            label={t('metrics.cards.accepted')}
            value={formatNumber(totals.acceptedCount, locale)}
            sub={`${t('metrics.cards.delivered')}: ${formatNumber(totals.deliveredCount, locale)}`}
            delta={prev ? deltaLabel(totals.acceptedCount, prev.acceptedCount) : undefined}
            vsLabel={t('metrics.vsPrevious')}
          />
          <MetricCard
            label={t('metrics.cards.deliveryRate')}
            value={pct(totals.deliveryRate)}
            sub={`${t('metrics.cards.bounced')}: ${formatNumber(totals.bouncedCount, locale)} (${pct(bounceRate)})`}
            tooltip={totals.deliveryRate === null ? t('metrics.unavailableTooltip') : undefined}
          />
          <MetricCard
            label={t('metrics.cards.complaintRate')}
            value={pct(totals.complaintRate)}
            sub={`${t('metrics.cards.complained')}: ${formatNumber(totals.complainedCount, locale)}`}
            tooltip={totals.complaintRate === null ? t('metrics.unavailableTooltip') : undefined}
          />
          <MetricCard
            label={t('metrics.cards.inbound')}
            value={formatNumber(totals.inboundCount, locale)}
            delta={prev ? deltaLabel(totals.inboundCount, prev.inboundCount) : undefined}
            vsLabel={t('metrics.vsPrevious')}
          />
          <MetricCard
            label={t('metrics.cards.scheduledQueued')}
            value={formatNumber(totals.scheduledCount + totals.queuedCount, locale)}
          />
          <MetricCard
            label={t('metrics.cards.deferredFailedUnknown')}
            value={`${formatNumber(totals.deferredCount, locale)} / ${formatNumber(totals.failedCount, locale)} / ${formatNumber(totals.unknownCount, locale)}`}
            className="sm:col-span-2"
          />
        </div>
      ) : null}

      <Alert>
        <Info className="size-4" />
        <AlertDescription>{t('metrics.accuracyNote')}</AlertDescription>
      </Alert>

      {/* Time-Series Volume Chart */}
      <Card>
        <CardHeader>
          <CardTitle>{t('metrics.volumeChartTitle')}</CardTitle>
          <CardDescription>{t('metrics.volumeChartSubtitle')}</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="h-72 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={chartData} margin={{ top: 8, right: 12, left: -12, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
                <XAxis dataKey="label" tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }} tickLine={false} axisLine={false} />
                <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }} tickLine={false} axisLine={false} />
                <ChartTooltip
                  contentStyle={{
                    backgroundColor: 'var(--popover)',
                    borderColor: 'var(--border)',
                    borderRadius: '0.5rem',
                    fontSize: '0.75rem',
                  }}
                />
                <Area type="monotone" dataKey="accepted" name={t('metrics.cards.accepted')} stroke="var(--chart-1)" fill="var(--chart-1)" fillOpacity={0.14} strokeWidth={2} />
                <Area type="monotone" dataKey="delivered" name={t('metrics.cards.delivered')} stroke="var(--chart-2)" fill="var(--chart-2)" fillOpacity={0.14} strokeWidth={2} />
                <Area type="monotone" dataKey="inbound" name={t('metrics.cards.inbound')} stroke="var(--chart-4)" fill="var(--chart-4)" fillOpacity={0.12} strokeWidth={2} />
                <Area type="monotone" dataKey="bounced" name={t('metrics.cards.bounced')} stroke="var(--chart-3)" fill="var(--chart-3)" fillOpacity={0.14} strokeWidth={2} />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </CardContent>
      </Card>

      {/* Breakdowns */}
      {data && (
        <Card>
          <CardHeader>
            <CardTitle>{t('metrics.breakdownsTitle')}</CardTitle>
          </CardHeader>
          <CardContent>
            <Tabs defaultValue="provider">
              <TabsList>
                <TabsTrigger value="provider">{t('metrics.tabs.provider')}</TabsTrigger>
                <TabsTrigger value="inbox">{t('metrics.tabs.inbox')}</TabsTrigger>
                <TabsTrigger value="domain">{t('metrics.tabs.domain')}</TabsTrigger>
              </TabsList>

              <TabsContent value="provider">
                <BreakdownTable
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

function MetricCard({
  label,
  value,
  sub,
  delta,
  vsLabel,
  tooltip,
  className,
}: {
  label: string
  value: string
  sub?: string
  delta?: string
  vsLabel?: string
  tooltip?: string
  className?: string
}) {
  return (
    <Card className={`py-4 gap-1.5 ${className ?? ''}`}>
      <CardHeader className="flex-row items-center justify-between space-y-0 pb-0">
        <span className="text-xs font-medium text-muted-foreground">{label}</span>
        {tooltip && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Info className="size-3.5 text-muted-foreground cursor-help" />
            </TooltipTrigger>
            <TooltipContent>{tooltip}</TooltipContent>
          </Tooltip>
        )}
      </CardHeader>
      <CardContent>
        <div className="text-xl font-semibold tracking-tight tabular-nums">{value}</div>
        {sub && <p className="text-[11px] text-muted-foreground mt-1 truncate">{sub}</p>}
        {delta && vsLabel && (
          <p className="text-[11px] text-muted-foreground mt-1 tabular-nums">
            {delta} {vsLabel}
          </p>
        )}
      </CardContent>
    </Card>
  )
}

function BreakdownTable({
  rows,
  locale,
  pct,
}: {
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
    return <p className="text-xs text-muted-foreground py-6 text-center">{t('metrics.noBreakdownData')}</p>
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
        {rows.map((row) => (
          <TableRow key={row.key}>
            <TableCell className="font-medium">
              <div className="flex items-center gap-2">
                <span className="truncate max-w-52">{row.label}</span>
                {row.badge && <Badge variant="outline" className="text-[10px]">{row.badge}</Badge>}
              </div>
            </TableCell>
            <TableCell className="text-right tabular-nums">{formatNumber(row.totals.uniqueOutboundMessages, locale)}</TableCell>
            <TableCell className="text-right tabular-nums">{formatNumber(row.totals.acceptedCount, locale)}</TableCell>
            <TableCell className="text-right tabular-nums">{formatNumber(row.totals.deliveredCount, locale)}</TableCell>
            <TableCell className="text-right tabular-nums">{formatNumber(row.totals.bouncedCount, locale)}</TableCell>
            <TableCell className="text-right tabular-nums">{pct(row.totals.deliveryRate)}</TableCell>
            <TableCell className="text-right tabular-nums">{pct(row.totals.complaintRate)}</TableCell>
            <TableCell className="text-right tabular-nums">{formatNumber(row.totals.inboundCount, locale)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}
