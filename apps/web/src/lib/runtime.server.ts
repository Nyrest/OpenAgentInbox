import {
  AttachmentService, AuthzService, ConfigService, DomainService, DomainSetupService, DraftService, InboxFilterService, InboxService, MessageService,
  EventService, LabelService, MetricsService, OrganizationService, ProviderIngressService, ProviderService, ProviderSetupService,
  SearchService, UserPreferenceService,
} from '@openagentinbox/core'
import { bootstrapInitialAdmin, createDbClient, runMigrations, type DbClient } from '@openagentinbox/db'
import { CloudflareDnsService, createInboundProvider, createOutboundProvider } from '@openagentinbox/providers'
import { inboundDriverSchema, outboundDriverSchema } from '@openagentinbox/shared'
import type { HostResolver } from '@openagentinbox/shared/ssrf'
import { createAttachmentStorage } from '@openagentinbox/storage'
import { createAuth } from './auth'
import { createCredentialVerifier } from './credentials.server'

export type WebRuntimeOptions = {
  eventResolver?: HostResolver
  /** The caller owns any supplied database connection. */
  dbClient?: Pick<DbClient, 'db'>
}

async function startWebRuntime({ eventResolver, dbClient }: WebRuntimeOptions = {}) {
  const connection = dbClient
    ? { db: dbClient.db, close: async () => {} }
    : createDbClient({ databaseUrl: process.env.DATABASE_URL })
  try {
    await runMigrations(connection.db)
    const auth = createAuth(connection.db)
    const { organizationId } = await bootstrapInitialAdmin(connection.db, auth)
    const authz = new AuthzService(connection.db, createCredentialVerifier(auth))
    const { db } = connection
    const storage = createAttachmentStorage()
    const providers = new ProviderService(db, authz, { setupOrganizationId: organizationId })
    const messages = new MessageService(db, authz, storage)
    const cloudflare = process.env.CLOUDFLARE_DNS_API_TOKEN
      ? new CloudflareDnsService({
        apiToken: process.env.CLOUDFLARE_DNS_API_TOKEN,
        confirmationSecret: auth.options.secret!,
      })
      : undefined
    const config = new ConfigService(db, authz, {
      initialOrganizationId: organizationId,
      verifiers: {
        inbound: async ({ driver, fields }) => {
          if (driver === 'cloudflare') return 'unavailable'
          await createInboundProvider(inboundDriverSchema.parse(driver), fields).testConnection()
        },
        outbound: ({ driver, fields }) => createOutboundProvider(outboundDriverSchema.parse(driver), fields).testConnection(),
      },
    })
    await config.initialize()
    const domains = new DomainService(db, authz, { cloudflare })
    const domainSetup = new DomainSetupService(db, authz, providers, domains, {
      confirmationSecret: auth.options.secret!,
      serverCloudflareToken: process.env.CLOUDFLARE_DNS_API_TOKEN || undefined,
    })
    return {
      ...connection,
      auth,
      authz,
      config,
      organizations: new OrganizationService(db, authz),
      preferences: new UserPreferenceService(db),
      providers,
      domains,
      domainSetup,
      inboxes: new InboxService(db, authz),
      inboxFilters: new InboxFilterService(db, authz),
      labels: new LabelService(db, authz),
      messages,
      drafts: new DraftService(db, authz, messages),
      attachments: new AttachmentService(db, authz, storage),
      metrics: new MetricsService(db, authz),
      events: new EventService(db, authz, { resolveHostname: eventResolver }),
      search: new SearchService(db, authz),
      providerIngress: new ProviderIngressService(db, storage, providers, messages),
      providerSetup: new ProviderSetupService(db, authz, providers, {
        publicOrigin: () => config.publicOrigin(String(auth.options.baseURL)),
        onDomainReady: (actor, organizationId, input) => domainSetup.registerFromProvider(actor, organizationId, input),
      }),
      storage,
    }
  } catch (error) {
    await connection.close()
    throw error
  }
}

export type WebRuntime = Awaited<ReturnType<typeof startWebRuntime>>
let runtime: ReturnType<typeof startWebRuntime> | undefined

export function getWebRuntime(options?: WebRuntimeOptions): Promise<WebRuntime> {
  runtime ??= startWebRuntime(options).catch((error: unknown) => {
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
