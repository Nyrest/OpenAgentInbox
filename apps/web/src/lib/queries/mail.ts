import { queryOptions } from '@tanstack/react-query'
import { listDomains, listDomainSummaries, listVerifiedDomainOptions } from '@/server/domains.functions'
import { listInboxes } from '@/server/inboxes.functions'
import { listProviderConnections } from '@/server/providers.functions'

export const inboxesOptions = (organizationId: string | null) => queryOptions({
  queryKey: ['inboxes', organizationId],
  queryFn: () => listInboxes({ data: { organizationId: organizationId ?? undefined } }),
  enabled: Boolean(organizationId),
})

export const providersOptions = (organizationId: string | null) => queryOptions({
  queryKey: ['providers', organizationId],
  queryFn: () => listProviderConnections({ data: { organizationId: organizationId! } }),
  enabled: Boolean(organizationId),
})

export const domainsOptions = (organizationId: string | null) => queryOptions({
  queryKey: ['domains', organizationId],
  queryFn: () => listDomains({ data: { organizationId: organizationId! } }),
  enabled: Boolean(organizationId),
})

export const domainSummariesOptions = (organizationId: string | null) => queryOptions({
  queryKey: ['domain-summaries', organizationId],
  queryFn: () => listDomainSummaries({ data: { organizationId: organizationId! } }),
  enabled: Boolean(organizationId),
})

export const verifiedDomainsOptions = (organizationId: string | null) => queryOptions({
  queryKey: ['domains', organizationId, 'verified-options'],
  queryFn: () => listVerifiedDomainOptions({ data: { organizationId: organizationId! } }),
  enabled: Boolean(organizationId),
})
