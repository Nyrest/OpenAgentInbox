import type { Db } from '@openagentinbox/db'
import type { AttachmentStorage } from '@openagentinbox/storage'
import { sql } from 'drizzle-orm'

type HealthDependencies = { db: Db; storage: Pick<AttachmentStorage, 'checkReady'> }

export function createHealthHandler(getDependencies: () => Promise<HealthDependencies>) {
  return async (): Promise<Response> => {
    const checks = { database: false, storage: false }
    try {
      const { db, storage } = await getDependencies()
      const results = await Promise.allSettled([
        db.execute(sql`SELECT 1`),
        storage.checkReady(),
      ])
      checks.database = results[0].status === 'fulfilled'
      checks.storage = results[1].status === 'fulfilled'
    } catch {
      // Startup failure leaves both readiness checks unavailable.
    }

    const ready = checks.database && checks.storage
    return Response.json({ status: ready ? 'ok' : 'unavailable', checks }, {
      status: ready ? 200 : 503,
      headers: { 'Cache-Control': 'no-store' },
    })
  }
}
