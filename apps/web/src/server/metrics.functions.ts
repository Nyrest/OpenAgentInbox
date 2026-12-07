import { metricsQuerySchema } from '@openagentinbox/core'
import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { readWorkerStatus } from '../lib/worker-status.server'
import { requireWebSession } from './session.server'

export const getWorkerStatus = createServerFn().handler(async () => {
  const { actor, authz, db } = await requireWebSession()
  await authz.requirePlatformAdmin(actor)
  return readWorkerStatus(db)
})

export const getMailMetrics = createServerFn()
  .validator(z.strictObject({
    organizationId: z.string().min(1).max(128), query: metricsQuerySchema, summaryOnly: z.boolean().optional(),
  }))
  .handler(async ({ data }) => {
    const { actor, metrics } = await requireWebSession()
    return metrics.overview(actor, data.organizationId, data.query, data.summaryOnly ? 'summary' : 'all')
  })
