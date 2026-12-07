import { createDbClient, runMigrations, verifyEncryptionKey, type DbClient } from '@openagentinbox/db'
import type { ServerEnv } from '@openagentinbox/shared'
import { createAttachmentStorage } from '@openagentinbox/storage'

export async function startInfrastructure(env: ServerEnv, client: DbClient = createDbClient({ databaseUrl: env.DATABASE_URL })) {
  try {
    await runMigrations(client.db)
    await verifyEncryptionKey(client.db, env.BETTER_AUTH_SECRET)
    const storage = createAttachmentStorage(env)
    try {
      await storage.ensureBucket()
    } catch {
      throw new Error(`Object storage bucket "${env.S3_BUCKET}" is not reachable with the configured S3 credentials`)
    }
    return { ...client, storage }
  } catch (error) {
    await client.close()
    throw error
  }
}
