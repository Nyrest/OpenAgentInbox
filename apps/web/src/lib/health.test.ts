import { afterAll, beforeAll, expect, test } from 'bun:test'
import { PGlite } from '@electric-sql/pglite'
import { createDbClient, runMigrations, workerHeartbeats } from '@openagentinbox/db'
import { MemoryStreamingStorage } from '@openagentinbox/storage'
import { createHealthHandler } from './health.server'

let connection: ReturnType<typeof createDbClient>

beforeAll(async () => {
  connection = createDbClient({ pglite: new PGlite() })
  await runMigrations(connection.db)
})

afterAll(async () => {
  await connection?.close()
})

test('/api/health returns readiness with PostgreSQL and attachment storage available', async () => {
  const handler = createHealthHandler(async () => ({ db: connection.db, storage: new MemoryStreamingStorage() }))
  const ready = await handler()
  expect(ready.status).toBe(200)
  expect(ready.headers.get('cache-control')).toBe('no-store')
  expect(await ready.json()).toEqual({ status: 'ok', checks: { database: true, storage: true }, worker: 'missing' })
})

test('/api/health reports storage and startup failures without disclosing errors', async () => {
  const storageFailure = createHealthHandler(async () => ({
    db: connection.db,
    storage: { checkReady: async () => { throw new Error('secret configuration') } },
  }))
  const unavailable = await storageFailure()
  expect(unavailable.status).toBe(503)
  expect(await unavailable.json()).toEqual({ status: 'unavailable', checks: { database: true, storage: false }, worker: 'missing' })

  const startupFailure = createHealthHandler(async () => { throw new Error('secret database URL') })
  const notStarted = await startupFailure()
  expect(notStarted.status).toBe(503)
  expect(await notStarted.json()).toEqual({ status: 'unavailable', checks: { database: false, storage: false }, worker: 'missing' })
})

test('health ignores stale heartbeats and reports a fresh worker', async () => {
  const handler = createHealthHandler(async () => ({ db: connection.db, storage: new MemoryStreamingStorage() }))
  const heartbeat = { workerId: 'fixture', hostname: 'fixture', startedAt: new Date(0), lastSeenAt: new Date(0) }
  await connection.db.insert(workerHeartbeats).values(heartbeat)
  expect(await (await handler()).json()).toMatchObject({ worker: 'missing' })
  await connection.db.update(workerHeartbeats).set({ lastSeenAt: new Date() })
  expect(await (await handler()).json()).toMatchObject({ worker: 'ok' })
})
