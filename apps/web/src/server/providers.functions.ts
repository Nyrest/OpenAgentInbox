import { createProviderConnectionSchema, testProviderConnectionSchema, updateProviderConnectionSchema } from '@openagentinbox/core'
import { generateCloudflareEmailWorker } from '@openagentinbox/providers'
import { NotFoundError } from '@openagentinbox/shared'
import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { requireWebSession } from './session.server'

const id = z.string().min(1).max(128)
const organization = z.strictObject({ organizationId: id })
const connection = organization.extend({ connectionId: id })

export const listProviderConnections = createServerFn().validator(organization).handler(async ({ data }) => {
  const { actor, providers } = await requireWebSession()
  return providers.list(actor, data.organizationId)
})

export const getProviderConnection = createServerFn().validator(connection).handler(async ({ data }) => {
  const { actor, providers } = await requireWebSession()
  return providers.get(actor, data.organizationId, data.connectionId)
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

export const getCloudflareEmailWorker = createServerFn().validator(connection).handler(async ({ data }) => {
  const { actor, auth, providers } = await requireWebSession()
  const provider = await providers.get(actor, data.organizationId, data.connectionId)
  if (provider.direction !== 'inbound' || provider.driver !== 'cloudflare') throw new NotFoundError()
  const endpoint = new URL(`/webhooks/inbound/cloudflare/${encodeURIComponent(provider.id)}`, String(auth.options.baseURL))
  return { endpoint: endpoint.href, source: generateCloudflareEmailWorker({ endpoint: endpoint.href }) }
})
