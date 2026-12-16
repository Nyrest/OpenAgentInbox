import { infiniteQueryOptions, queryOptions } from '@tanstack/react-query'
import { listApiKeys } from '@/server/api-keys.functions'
import { hasActiveMcpSubscription, listEventSubscriptions, listEvents, listMcpEventSubscriptions } from '@/server/events.functions'
import { listOAuthClients, listOAuthGrants } from '@/server/oauth.functions'

export const apiKeysOptions = (organizationId: string | null) => queryOptions({
  queryKey: ['api-keys', organizationId],
  queryFn: () => listApiKeys({ data: { organizationId: organizationId! } }),
  enabled: Boolean(organizationId),
})

export const grantsOptions = queryOptions({
  queryKey: ['oauth-grants'],
  queryFn: () => listOAuthGrants(),
})

export const clientsOptions = queryOptions({
  queryKey: ['oauth-clients'],
  queryFn: () => listOAuthClients(),
})

export const subscriptionsOptions = (organizationId: string | null) => queryOptions({
  queryKey: ['event-subs', organizationId],
  queryFn: () => listEventSubscriptions({ data: { organizationId: organizationId!, limit: 50 } }),
  enabled: Boolean(organizationId),
})

export const mcpSubscriptionsOptions = (organizationId: string) => infiniteQueryOptions({
  queryKey: ['mcp-event-subs', organizationId, 'list'],
  initialPageParam: undefined as string | undefined,
  queryFn: ({ pageParam }) => listMcpEventSubscriptions({ data: { organizationId, cursor: pageParam, limit: 50 } }),
  getNextPageParam: page => page.nextCursor,
})

export const activeMcpSubscriptionOptions = (organizationId: string | null) => queryOptions({
  queryKey: ['mcp-event-subs', organizationId, 'active'],
  queryFn: () => hasActiveMcpSubscription({ data: { organizationId: organizationId! } }),
  enabled: Boolean(organizationId),
})

export const recentEventsOptions = (organizationId: string | null) => queryOptions({
  queryKey: ['events-recent', organizationId],
  queryFn: () => listEvents({ data: { organizationId: organizationId!, limit: 20 } }),
  enabled: Boolean(organizationId),
})
