import { AuthzService, ConfigService, OrganizationService, UserPreferenceService } from '@openagentinbox/core'
import { bootstrapInitialAdmin, createDbClient, runMigrations } from '@openagentinbox/db'
import { createAttachmentStorage } from '@openagentinbox/storage'
import { createAuth } from './auth'
import { createCredentialVerifier } from './credentials.server'

async function startWebRuntime() {
  const connection = createDbClient({ databaseUrl: process.env.DATABASE_URL })
  try {
    await runMigrations(connection.db)
    const auth = createAuth(connection.db)
    await bootstrapInitialAdmin(connection.db, auth)
    const authz = new AuthzService(connection.db, createCredentialVerifier(auth))
    return {
      ...connection,
      auth,
      authz,
      config: new ConfigService(connection.db, authz),
      organizations: new OrganizationService(connection.db, authz),
      preferences: new UserPreferenceService(connection.db),
      storage: createAttachmentStorage(),
    }
  } catch (error) {
    await connection.close()
    throw error
  }
}

export type WebRuntime = Awaited<ReturnType<typeof startWebRuntime>>
let runtime: ReturnType<typeof startWebRuntime> | undefined

export function getWebRuntime(): Promise<WebRuntime> {
  runtime ??= startWebRuntime().catch((error: unknown) => {
    runtime = undefined
    throw error
  })
  return runtime
}

export async function closeWebRuntime(): Promise<void> {
  const activeRuntime = runtime
  runtime = undefined
  await (await activeRuntime)?.close()
}
