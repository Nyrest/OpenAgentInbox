import { createProviderConnectionSchema, testProviderConnectionSchema, updateProviderConnectionSchema } from '@openagentinbox/core'
import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { requireWebSession } from './session.server'

const id = z.string().min(1).max(128)
const organization = z.strictObject({ organizationId: id })
const connection = organization.extend({ connectionId: id })
const setupInput = organization.extend({ input: z.unknown() })

const webhookPaths: Record<string, string> = {
  'inbound:cloudflare': 'inbound/cloudflare',
  'inbound:resend': 'inbound/resend',
  'outbound:resend': 'events/resend',
  'inbound:ses': 'inbound/ses',
  'outbound:ses': 'inbound/ses',
}

export const listProviderConnections = createServerFn().validator(organization).handler(async ({ data }) => {
  const { actor, providers, config, auth } = await requireWebSession()
  const [rows, origin] = await Promise.all([
    providers.list(actor, data.organizationId),
    config.publicOrigin(String(auth.options.baseURL)),
  ])
  return rows.map((row) => {
    const path = webhookPaths[`${row.direction}:${row.driver}`]
    return { ...row, webhookUrl: path ? new URL(`/webhooks/${path}/${encodeURIComponent(row.id)}`, origin).href : null }
  })
})

export const createProviderConnection = createServerFn({ method: 'POST' })
  .validator(organization.extend({ connection: createProviderConnectionSchema }))
  .handler(async ({ data }) => {
    const { actor, providers } = await requireWebSession()
    return providers.create(actor, data.organizationId, data.connection)
  })

export const updateProviderConnection = createServerFn({ method: 'POST' })
  .validator(connection.extend({ changes: updateProviderConnectionSchema }))
  .handler(async ({ data }) => {
    const { actor, providers } = await requireWebSession()
    return providers.update(actor, data.organizationId, data.connectionId, data.changes)
  })

export const deleteProviderConnection = createServerFn({ method: 'POST' })
  .validator(connection)
  .handler(async ({ data }) => {
    const { actor, providers } = await requireWebSession()
    await providers.remove(actor, data.organizationId, data.connectionId)
    return { deleted: true }
  })

export const testProviderConnection = createServerFn({ method: 'POST' })
  .validator(organization.extend({
    connectionId: id.optional(),
    configuration: testProviderConnectionSchema,
  }))
  .handler(async ({ data }) => {
    const { actor, providers } = await requireWebSession()
    return providers.testConnection(actor, data.organizationId, data.configuration, data.connectionId)
  })

// ---- Guided setup (Cloudflare / Amazon SES) ---------------------------------
// Inputs are validated by the shared service layer. POST keeps tokens and keys out of URLs.

export const getProviderSetupEnvironment = createServerFn().validator(organization).handler(async ({ data }) => {
  const { actor, providerSetup } = await requireWebSession()
  return providerSetup.environment(actor, data.organizationId)
})

export const listCloudflareZones = createServerFn({ method: 'POST' }).validator(setupInput).handler(async ({ data }) => {
  const { actor, providerSetup } = await requireWebSession()
  return providerSetup.cloudflareZones(actor, data.organizationId, data.input)
})

export const planCloudflareSetup = createServerFn({ method: 'POST' }).validator(setupInput).handler(async ({ data }) => {
  const { actor, providerSetup } = await requireWebSession()
  return providerSetup.cloudflarePlan(actor, data.organizationId, data.input)
})

export const runCloudflareSetup = createServerFn({ method: 'POST' }).validator(setupInput).handler(async ({ data }) => {
  const { actor, providerSetup } = await requireWebSession()
  return providerSetup.cloudflareConnect(actor, data.organizationId, data.input)
})

export const inspectAwsAccount = createServerFn({ method: 'POST' }).validator(setupInput).handler(async ({ data }) => {
  const { actor, providerSetup } = await requireWebSession()
  return providerSetup.awsInspect(actor, data.organizationId, data.input)
})

export const getAwsDomain = createServerFn({ method: 'POST' }).validator(setupInput).handler(async ({ data }) => {
  const { actor, providerSetup } = await requireWebSession()
  return providerSetup.awsDomain(actor, data.organizationId, data.input)
})

export const runAwsSetup = createServerFn({ method: 'POST' }).validator(setupInput).handler(async ({ data }) => {
  const { actor, providerSetup } = await requireWebSession()
  return providerSetup.awsConnect(actor, data.organizationId, data.input)
})

export const checkMxRecord = createServerFn({ method: 'POST' }).validator(setupInput).handler(async ({ data }) => {
  const { actor, providerSetup } = await requireWebSession()
  return providerSetup.checkMx(actor, data.organizationId, data.input)
})
