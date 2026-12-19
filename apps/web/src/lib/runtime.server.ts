import {
  AuthzService, AutomationService, DomainService, DomainSetupService, DraftService, InboxFilterService, InboxService,
  enqueueCloudflareWorkers, EventService, LabelService, NotificationService, OrganizationService, ProviderIngressService, ProviderSetupService,
  UserPreferenceService, type ProviderSetupOptions,
} from '@openagentinbox/core'
import { issueInitialSetupToken } from '@openagentinbox/db'
import { loadServerEnv, type ServerEnv } from '@openagentinbox/shared'
import type { HostResolver } from '@openagentinbox/shared/ssrf'
import { createAuth } from './auth'
import { createCredentialVerifier } from './credentials.server'
import { startInfrastructure } from './infrastructure.server'
import { createServices } from './services.server'

type Infrastructure = Awaited<ReturnType<typeof startInfrastructure>>
export type WebRuntimeOptions = {
  env?: ServerEnv
  eventResolver?: HostResolver
  cloudflareFetch?: ProviderSetupOptions['cloudflareFetch']
  /** The caller owns the initialized infrastructure when supplied. */
  infrastructure?: Pick<Infrastructure, 'db' | 'storage'>
}

async function startWebRuntime({ env = loadServerEnv(), eventResolver, cloudflareFetch, infrastructure }: WebRuntimeOptions = {}) {
  const connection = infrastructure ? { ...infrastructure, close: async () => {} } : await startInfrastructure(env)
  try {
    const encryptionKey = env.BETTER_AUTH_SECRET
    const { db, storage } = connection
    const auth = createAuth(db, env)
    const authz = new AuthzService(db, createCredentialVerifier(auth))
    const services = createServices({ db, storage, authz, encryptionKey })
    const { config, messages, providers } = services
    const publicOrigin = () => config.publicOrigin(env.BETTER_AUTH_URL)
    await config.initialize()
    await enqueueCloudflareWorkers(db)
    const domains = new DomainService(db, authz, {
      cloudflare: (domain) => domainSetup.cloudflareDns(domain),
      zoneOwnership: (domain) => domainSetup.zoneOwnership(domain),
    })
    const domainSetup: DomainSetupService = new DomainSetupService(db, authz, providers, domains, {
      confirmationSecret: env.BETTER_AUTH_SECRET,
      publicOrigin,
      encryptionKey,
    })
    const token = await issueInitialSetupToken(db)
    if (token) {
      const url = `${env.BETTER_AUTH_URL}/welcome#token=${token}`
      console.log(JSON.stringify({ event: 'setup.admin_required', url }))
      console.log(`Open this link to create the administrator account: ${url}`)
    }
    return {
      ...connection,
      ...services,
      auth,
      authz,
      cloudflareFetch,
      notifications: new NotificationService(db, authz),
      organizations: new OrganizationService(db, authz),
      preferences: new UserPreferenceService(db),
      domains,
      domainSetup,
      automations: new AutomationService(db, authz, { encryptionKey }),
      inboxes: new InboxService(db, authz, domainSetup),
      inboxFilters: new InboxFilterService(db, authz),
      labels: new LabelService(db, authz),
      drafts: new DraftService(db, authz, messages),
      events: new EventService(db, authz, { resolveHostname: eventResolver, encryptionKey }),
      providerIngress: new ProviderIngressService(db, storage, providers, messages),
      providerSetup: new ProviderSetupService(authz, providers, {
        cloudflareFetch,
        publicOrigin,
      }),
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
