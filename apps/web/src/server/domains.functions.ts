import { createDomainSchema, domainDnsRecordsInputSchema, domainLinkInputSchema, updateDomainSchema } from '@openagentinbox/core'
import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { requireWebSession } from './session.server'

const id = z.string().min(1).max(128)
const organization = z.strictObject({ organizationId: id })
const domain = organization.extend({ domainId: id })
const dns = domain.extend({ records: domainDnsRecordsInputSchema })

const domainInput = domain.extend({ input: z.unknown().optional() })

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
export const checkDomainSetup = createServerFn({ method: 'POST' }).validator(domain).handler(async ({ data }) => {
  const { actor, domainSetup } = await requireWebSession()
  return domainSetup.check(actor, data.organizationId, data.domainId)
})

export const linkDomainServices = createServerFn({ method: 'POST' })
  .validator(domain.extend({ input: domainLinkInputSchema }))
  .handler(async ({ data }) => {
    const { actor, domainSetup } = await requireWebSession()
    return domainSetup.link(actor, data.organizationId, data.domainId, data.input)
  })

export const connectDomainCloudflare = createServerFn({ method: 'POST' }).validator(domainInput).handler(async ({ data }) => {
  const { actor, domainSetup } = await requireWebSession()
  return domainSetup.connectCloudflare(actor, data.organizationId, data.domainId, data.input)
})

export const disconnectDomainDns = createServerFn({ method: 'POST' }).validator(domain).handler(async ({ data }) => {
  const { actor, domainSetup } = await requireWebSession()
  return domainSetup.disconnectDns(actor, data.organizationId, data.domainId)
})

export const autoConfigureDomain = createServerFn({ method: 'POST' }).validator(domainInput).handler(async ({ data }) => {
  const { actor, domainSetup } = await requireWebSession()
  return domainSetup.autoConfigure(actor, data.organizationId, data.domainId, data.input ?? {})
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

export const verifyDomain = createServerFn({ method: 'POST' }).validator(domain).handler(async ({ data }) => {
  const { actor, domains } = await requireWebSession()
  return domains.verify(actor, data.organizationId, data.domainId)
})

export const detectCloudflareZone = createServerFn({ method: 'POST' }).validator(domain).handler(async ({ data }) => {
  const { actor, domains } = await requireWebSession()
  return domains.detectCloudflareZone(actor, data.organizationId, data.domainId)
})

export const previewCloudflareDns = createServerFn({ method: 'POST' }).validator(dns).handler(async ({ data }) => {
  const { actor, domains } = await requireWebSession()
  return domains.previewCloudflare(actor, data.organizationId, data.domainId, data.records)
})

export const applyCloudflareDns = createServerFn({ method: 'POST' })
  .validator(dns.extend({
    confirmationToken: z.string().min(1).max(2048).optional(),
    previewExpiresAt: z.iso.datetime().optional(),
  }))
  .handler(async ({ data }) => {
    const { actor, domains } = await requireWebSession()
    return domains.applyCloudflare(actor, data.organizationId, data.domainId, data.records, data.confirmationToken, data.previewExpiresAt)
  })
