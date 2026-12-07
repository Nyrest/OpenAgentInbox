import type { Db } from '@openagentinbox/db'
import type { AttachmentStorage } from '@openagentinbox/storage'
import { sql } from 'drizzle-orm'
import { readWorkerStatus } from './worker-status.server'

type HealthDependencies = { db: Db; storage: Pick<AttachmentStorage, 'checkReady'> }

export function createHealthHandler(getDependencies: () => Promise<HealthDependencies>) {
  return async (): Promise<Response> => {
    const checks = { database: false, storage: false }
    let worker: Awaited<ReturnType<typeof readWorkerStatus>> = 'missing'
    try {
      const { db, storage } = await getDependencies()
      const results = await Promise.allSettled([
        db.execute(sql`SELECT 1`),
        storage.checkReady(),
        readWorkerStatus(db),
      ])
      checks.database = results[0].status === 'fulfilled'
      checks.storage = results[1].status === 'fulfilled'
      if (results[2].status === 'fulfilled') worker = results[2].value
    } catch {
      // Startup failure leaves both readiness checks unavailable.
    }

    const ready = checks.database && checks.storage
    return Response.json({ status: ready ? 'ok' : 'unavailable', checks, worker }, {
      status: ready ? 200 : 503,
      headers: { 'Cache-Control': 'no-store' },
    })
  }
}
