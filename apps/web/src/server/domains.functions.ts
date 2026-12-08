import { createDomainSchema, domainLinkInputSchema, updateDomainSchema, type DomainSetupView, type ServiceLink } from '@openagentinbox/core'
import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { requireWebSession } from './session.server'

const id = z.string().min(1).max(128)
const organization = z.strictObject({ organizationId: id })
const domain = organization.extend({ domainId: id })

const domainInput = domain.extend({ input: z.unknown().optional() })

// The existing Domains screen uses translation keys for the original purposes and reasons.
type DomainsScreenService = Omit<ServiceLink, 'reason'> & {
  reason?: Exclude<ServiceLink['reason'], 'cloudflareSendingPermission'>
}

function domainsScreenView(view: DomainSetupView) {
  const service = (link: ServiceLink | null): DomainsScreenService | null => link && {
    ...link,
    reason: link.reason === 'cloudflareSendingPermission' ? 'cloudflareManagesSending' : link.reason,
  }
  return {
    ...view,
    services: { receiving: service(view.services.receiving), sending: service(view.services.sending) },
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

/** Domains with their linked services and record progress, for the Domains page. */
export const listDomainSummaries = createServerFn().validator(organization).handler(async ({ data }) => {
  const { actor, domainSetup } = await requireWebSession()
  return domainSetup.summaries(actor, data.organizationId)
})

/** Prepares the linked services and checks every record in live DNS. */
export const checkDomainSetup = createServerFn({ method: 'POST' }).validator(domain.extend({ routing: z.enum(['all', 'addresses']).optional() })).handler(async ({ data }) => {
  const { actor, domainSetup } = await requireWebSession()
  return domainsScreenView(await domainSetup.check(actor, data.organizationId, data.domainId, data.routing))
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
