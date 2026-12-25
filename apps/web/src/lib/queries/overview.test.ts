import { expect, spyOn, test } from 'bun:test'
import { QueryClient } from '@tanstack/react-query'
import * as metrics from '@/server/metrics.functions'
import { metricsOptions } from './overview'

function custom(customFrom: string, customTo: string, timezone = 'America/New_York') {
  return metricsOptions('org', { period: 'custom', customFrom, customTo, timezone })
}

test('incomplete and reversed custom ranges stay disabled', () => {
  const end = '2026-03-08T04:00'
  for (const start of ['', '2026-03-08', '2026-03-08T01:', '2026-03-08T05:00']) {
    expect(custom(start, end).enabled).toBe(false)
  }
  expect(custom(end, '').enabled).toBe(false)
})

test('custom range compares instants after resolving the spring gap', () => {
  const start = '2026-03-08T02:15'
  const end = '2026-03-08T03:00'
  expect(custom(start, end).enabled).toBe(false)
  expect(custom(start, end, 'UTC').enabled).toBe(true)
})

test('custom metrics key tracks the zone and the request uses the earlier autumn instant', async () => {
  const start = '2026-11-01T01:30'
  const end = '2026-11-01T02:00'
  const query = custom(start, end)
  expect(query.enabled).toBe(true)
  expect(query.queryKey).not.toEqual(custom(start, end, 'America/Toronto').queryKey)
  const client = new QueryClient()
  const request = spyOn(metrics, 'getMailMetrics').mockRejectedValue(new Error('offline'))
  try {
    await client.prefetchQuery(query)
    expect(request).toHaveBeenCalledWith({
      data: {
        organizationId: 'org',
        query: { period: 'custom', from: '2026-11-01T05:30:00.000Z', to: '2026-11-01T07:00:00.000Z' },
      },
    })
  } finally {
    request.mockRestore()
    client.clear()
  }
})
