import { queryOptions } from '@tanstack/react-query'
import { fromDatetimeLocal } from '@/lib/zoned-time'
import { listMessages } from '@/server/messages.functions'
import { getMailMetrics, getWorkerStatus } from '@/server/metrics.functions'

export const workerOptions = queryOptions({
  queryKey: ['worker-status'],
  queryFn: () => getWorkerStatus(),
  refetchInterval: 30_000,
})

export const recentMessagesOptions = (organizationId: string | null) => queryOptions({
  queryKey: ['messages', 'recent', organizationId],
  enabled: Boolean(organizationId),
  queryFn: () => listMessages({ data: { organizationId: organizationId!, limit: 8 } }),
})

export const overviewOptions = (organizationId: string | null) => queryOptions({
  queryKey: ['metrics', organizationId, '7d'],
  enabled: Boolean(organizationId),
  queryFn: () => getMailMetrics({ data: { organizationId: organizationId!, query: { period: '7d' }, summaryOnly: true } }),
})

export type PeriodRange = '24h' | '7d' | '30d' | '90d' | 'custom'

export function metricsOptions(organizationId: string | null, {
  period = '7d', customFrom = '', customTo = '', timezone = 'UTC', inboxId = 'all', domainId = 'all', providerId = 'all',
}: {
  period?: PeriodRange
  customFrom?: string
  customTo?: string
  timezone?: string
  inboxId?: string
  domainId?: string
  providerId?: string
} = {}) {
  const from = period === 'custom' && fromDatetimeLocal(customFrom, timezone)
  const to = period === 'custom' && fromDatetimeLocal(customTo, timezone)
  const range = from && to && from < to ? { from: from.toISOString(), to: to.toISOString() } : undefined
  return queryOptions({
    queryKey: ['metrics', organizationId, period, range, timezone, inboxId, domainId, providerId],
    enabled: Boolean(organizationId) && (period !== 'custom' || !!range),
    queryFn: () => getMailMetrics({
      data: {
        organizationId: organizationId!,
        query: {
          period,
          ...range,
          ...(inboxId !== 'all' ? { inboxId } : {}),
          ...(domainId !== 'all' ? { domainId } : {}),
          ...(providerId !== 'all' ? { providerId } : {}),
        },
      },
    }),
  })
}
