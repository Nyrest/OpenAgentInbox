import { workerHeartbeats, type Db } from '@openagentinbox/db'
import { gte, sql } from 'drizzle-orm'

export async function readWorkerStatus(db: Db): Promise<'ok' | 'missing'> {
  const [heartbeat] = await db.select({ workerId: workerHeartbeats.workerId }).from(workerHeartbeats)
    .where(gte(workerHeartbeats.lastSeenAt, sql`statement_timestamp() - interval '2 minutes'`)).limit(1)
  return heartbeat ? 'ok' : 'missing'
}
