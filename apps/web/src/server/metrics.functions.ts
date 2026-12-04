import { metricsQuerySchema } from '@openagentinbox/core'
import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { requireWebSession } from './session.server'

export const getMailMetrics = createServerFn()
  .validator(z.strictObject({
    organizationId: z.string().min(1).max(128), query: metricsQuerySchema, summaryOnly: z.boolean().optional(),
  }))
  .handler(async ({ data }) => {
    const { actor, metrics } = await requireWebSession()
    return metrics.overview(actor, data.organizationId, data.query, data.summaryOnly ? 'summary' : 'all')
  })
