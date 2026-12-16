import { queryOptions } from '@tanstack/react-query'
import { getAccountSecurity, listInstanceUsers } from '@/server/auth.functions'
import { listOrganizationInvitations, listOrganizationMembers } from '@/server/org.functions'
import { getSearchIndexStatus, listAIProviders } from '@/server/search.functions'

export const securityOptions = queryOptions({
  queryKey: ['account-security'],
  queryFn: () => getAccountSecurity(),
})

export const usersOptions = queryOptions({
  queryKey: ['instance-users'],
  queryFn: () => listInstanceUsers(),
})

export const membersOptions = (organizationId: string | null) => queryOptions({
  queryKey: ['org-members', organizationId],
  queryFn: () => listOrganizationMembers({ data: { organizationId: organizationId! } }),
  enabled: Boolean(organizationId),
})

export const invitationsOptions = (organizationId: string | null) => queryOptions({
  queryKey: ['org-invitations', organizationId],
  queryFn: () => listOrganizationInvitations({ data: { organizationId: organizationId! } }),
  enabled: Boolean(organizationId),
})

export const aiProvidersOptions = queryOptions({
  queryKey: ['ai-providers'],
  queryFn: () => listAIProviders(),
})

export const indexStatusOptions = queryOptions({
  queryKey: ['search-index-status'],
  queryFn: () => getSearchIndexStatus(),
})
