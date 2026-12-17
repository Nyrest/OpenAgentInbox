import { queryOptions, useQuery } from '@tanstack/react-query'
import { useWorkspace } from '@/lib/workspace'
import { listAutomations, manageableAutomationInboxes } from '@/server/automations.functions'
import { canManage } from './session'

export type AutomationRow = Awaited<ReturnType<typeof listAutomations>>[number]

export function automationAccess(role: string | undefined, grants: string[] = []) {
  const global = role !== undefined && canManage({ role })
  const ids = new Set(role === 'member' ? grants : [])
  const managesInbox = (id: string) => global || ids.has(id)
  return {
    global,
    managesInbox,
    canCreate: global || ids.size > 0,
    canEdit: ({ inboxIds }: { inboxIds: string[] | null }) =>
      global || (!!inboxIds?.length && inboxIds.every(managesInbox)),
  }
}

export function useAutomationAccess() {
  const { organizationId, activeOrganization, user } = useWorkspace()
  const role = activeOrganization?.role
  const grants = useQuery({
    queryKey: ['automation-inbox-grants', organizationId, user.id],
    queryFn: () => manageableAutomationInboxes({ data: { organizationId: organizationId! } }),
    enabled: !!organizationId && role === 'member',
  })
  return { ...automationAccess(role, grants.data), loading: grants.isLoading }
}

export const automationOptions = (organizationId: string, inboxId?: string) => queryOptions({
  queryKey: ['automations', organizationId, 'list', inboxId],
  queryFn: () => listAutomations({ data: { organizationId, inboxId } }),
})
