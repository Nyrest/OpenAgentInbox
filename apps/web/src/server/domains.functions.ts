import { createDomainSchema, domainDnsRecordsInputSchema, updateDomainSchema } from '@openagentinbox/core'
import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { requireWebSession } from './session.server'

const id = z.string().min(1).max(128)
const organization = z.strictObject({ organizationId: id })
const domain = organization.extend({ domainId: id })
const dns = domain.extend({ records: domainDnsRecordsInputSchema })

export const listDomains = createServerFn().validator(organization).handler(async ({ data }) => {
  const { actor, domains } = await requireWebSession()
  return domains.list(actor, data.organizationId)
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
