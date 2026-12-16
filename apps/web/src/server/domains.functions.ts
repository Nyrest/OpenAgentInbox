import { createDomainSchema, domainLinkInputSchema, updateDomainSchema, type DomainSetupView } from '@openagentinbox/core'
import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { requireWebSession } from './session.server'

const id = z.string().min(1).max(128)
const organization = z.strictObject({ organizationId: id })
const domain = organization.extend({ domainId: id })

const domainInput = domain.extend({ input: z.unknown().optional() })

function domainsScreenView(view: DomainSetupView) {
  return {
    ...view,
    records: view.records.map(record => ({
      ...record,
      purpose: record.purpose === 'returnPath' ? 'senderPolicy' as const : record.purpose,
    })),
  }
}

export const listDomains = createServerFn().validator(organization).handler(async ({ data }) => {
  const { actor, domains } = await requireWebSession()
  return domains.list(actor, data.organizationId)
})

export const listVerifiedDomainOptions = createServerFn().validator(organization).handler(async ({ data }) => {
  const { actor, domains } = await requireWebSession()
  return domains.listVerifiedDomainOptions(actor, data.organizationId)
})

/** Domains with their linked service and record progress, for the Domains page. */
export const listDomainSummaries = createServerFn().validator(organization).handler(async ({ data }) => {
  const { actor, domainSetup } = await requireWebSession()
  return domainSetup.summaries(actor, data.organizationId)
})

/** Aliases may point at inboxes on other domains in the workspace. */
export const getDomainAddressUsage = createServerFn().validator(domain).handler(async ({ data }) => {
  const { actor, domains, inboxes } = await requireWebSession()
  await domains.get(actor, data.organizationId, data.domainId)
  const visible = await inboxes.list(actor, data.organizationId)
  const local = visible.filter(inbox => inbox.domainId === data.domainId)
  let aliases = 0
  // Limit concurrent service calls until a grouped count is available.
  for (let i = 0; i < visible.length; i += 8) {
    const batch = await Promise.all(visible.slice(i, i + 8).map(inbox => inboxes.listAliases(actor, inbox.id)))
    for (const rows of batch) aliases += rows.filter(row => row.domainId === data.domainId).length
  }
  return {
    inboxes: local.length, active: local.filter(inbox => inbox.active).length, aliases,
    catchAll: local.find(inbox => inbox.isCatchAll)?.email ?? null,
  }
})

export const getDomainSetup = createServerFn().validator(domain).handler(async ({ data }) => {
  const { actor, domainSetup } = await requireWebSession()
  return domainsScreenView(await domainSetup.view(actor, data.organizationId, data.domainId))
})

/** The setup screen also checks on open. Only explicit actions may change native settings. */
export const checkDomainSetup = createServerFn({ method: 'POST' }).validator(domain.extend({
  routing: z.enum(['all', 'addresses']).optional(), prepareNative: z.boolean().optional(),
})).handler(async ({ data }) => {
  const { actor, domainSetup } = await requireWebSession()
  return domainsScreenView(await domainSetup.check(actor, data.organizationId, data.domainId, data.routing,
    data.prepareNative ?? data.routing !== undefined))
})

export const linkDomainServices = createServerFn({ method: 'POST' })
  .validator(domain.extend({ input: domainLinkInputSchema }))
  .handler(async ({ data }) => {
    const { actor, domainSetup } = await requireWebSession()
    return domainsScreenView(await domainSetup.link(actor, data.organizationId, data.domainId, data.input))
  })

export const connectDomainCloudflare = createServerFn({ method: 'POST' }).validator(domainInput).handler(async ({ data }) => {
  const { actor, domainSetup } = await requireWebSession()
  const result = await domainSetup.connectCloudflare(actor, data.organizationId, data.domainId, data.input)
  return result.ok ? { ...result, view: domainsScreenView(result.view) } : result
})

export const disconnectDomainDns = createServerFn({ method: 'POST' }).validator(domain).handler(async ({ data }) => {
  const { actor, domainSetup } = await requireWebSession()
  return domainsScreenView(await domainSetup.disconnectDns(actor, data.organizationId, data.domainId))
})

export const autoConfigureDomain = createServerFn({ method: 'POST' }).validator(domainInput).handler(async ({ data }) => {
  const { actor, domainSetup } = await requireWebSession()
  const result = await domainSetup.autoConfigure(actor, data.organizationId, data.domainId, data.input ?? {})
  return { ...result, view: domainsScreenView(result.view) }
})

export const exportDomainZoneFile = createServerFn().validator(domain).handler(async ({ data }) => {
  const { actor, domainSetup } = await requireWebSession()
  return domainSetup.zoneFile(actor, data.organizationId, data.domainId)
})

export const getDomain = createServerFn().validator(domain).handler(async ({ data }) => {
  const { actor, domains } = await requireWebSession()
  return domains.get(actor, data.organizationId, data.domainId)
})

export const createDomain = createServerFn({ method: 'POST' })
  .validator(organization.extend({ domain: createDomainSchema }))
  .handler(async ({ data }) => {
    const { actor, domains } = await requireWebSession()
    return domains.create(actor, data.organizationId, data.domain)
  })

export const updateDomain = createServerFn({ method: 'POST' })
  .validator(domain.extend({ changes: updateDomainSchema }))
  .handler(async ({ data }) => {
    const { actor, domains } = await requireWebSession()
    return domains.update(actor, data.organizationId, data.domainId, data.changes)
  })

export const deleteDomain = createServerFn({ method: 'POST' }).validator(domain).handler(async ({ data }) => {
  const { actor, domains } = await requireWebSession()
  await domains.remove(actor, data.organizationId, data.domainId)
  return { deleted: true }
})
