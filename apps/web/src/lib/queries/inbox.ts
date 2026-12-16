import type { InboxFilterCriteria } from '@openagentinbox/core'
import { infiniteQueryOptions, queryOptions } from '@tanstack/react-query'
import { listInboxDrafts, listInboxScheduledMessages } from '@/server/drafts.functions'
import { getMessage, listInboxLabels, listInboxMessages } from '@/server/messages.functions'

type PageParam = { cursor?: string; previous?: PageParam }
export const windowedPages = {
  initialPageParam: {} as PageParam,
  maxPages: 5,
  structuralSharing: false,
  getNextPageParam: (page: { nextCursor: string | null }, _pages: unknown[], pageParam: PageParam): PageParam | undefined =>
    page.nextCursor ? { cursor: page.nextCursor, previous: pageParam } : undefined,
  // The cursor chain retains navigation history without retaining the fetched messages.
  getPreviousPageParam: (_page: unknown, _pages: unknown[], pageParam: PageParam) => pageParam.previous,
}

type Browse = {
  organizationId?: string
  inboxId?: string
  folder: 'all' | 'inbox' | 'sent' | 'unread' | 'starred' | 'archived'
  criteria?: InboxFilterCriteria
}

export const messagesOptions = (browse: Browse) => infiniteQueryOptions({
  ...windowedPages,
  queryKey: ['messages', browse],
  queryFn: ({ pageParam }) => listInboxMessages({ data: { ...browse, limit: 50, cursor: pageParam.cursor } }),
})

export const draftsOptions = (organizationId: string | null, inboxId?: string) => infiniteQueryOptions({
  ...windowedPages,
  queryKey: ['drafts', organizationId, inboxId],
  queryFn: ({ pageParam }) => listInboxDrafts({ data: {
    organizationId: organizationId ?? undefined, inboxId, limit: 50, cursor: pageParam.cursor,
  } }),
})

export const scheduledOptions = (organizationId: string | null, inboxId?: string) => infiniteQueryOptions({
  ...windowedPages,
  queryKey: ['scheduled', organizationId, inboxId],
  queryFn: ({ pageParam }) => listInboxScheduledMessages({ data: {
    organizationId: organizationId ?? undefined, inboxId, limit: 50, cursor: pageParam.cursor,
  } }),
})

export const messageOptions = (inboxId?: string, messageId?: string, allowRemoteImages = false) => queryOptions({
  queryKey: ['message', inboxId, messageId, allowRemoteImages],
  enabled: Boolean(inboxId && messageId),
  queryFn: () => getMessage({ data: { inboxId: inboxId!, messageId: messageId!, allowRemoteImages } }),
})

export const labelsOptions = (inboxId?: string) => queryOptions({
  queryKey: ['labels', inboxId],
  enabled: Boolean(inboxId),
  queryFn: () => listInboxLabels({ data: { inboxId: inboxId! } }),
})
