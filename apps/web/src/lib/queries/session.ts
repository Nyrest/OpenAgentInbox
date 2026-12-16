import { queryOptions, type QueryClient } from '@tanstack/react-query'
import { redirect } from '@tanstack/react-router'
import { getCurrentOrganizations, getSessionSnapshot } from '@/server/auth.functions'
import type { WorkspaceSummary } from '@/lib/workspace'

export const sessionQueryOptions = queryOptions({
  queryKey: ['session'],
  queryFn: () => getSessionSnapshot(),
  staleTime: 60_000,
  // Remember the previous identity even if the tab is idle for a long time.
  gcTime: Infinity,
})

export const organizationsQuery = queryOptions({
  queryKey: ['organizations'],
  queryFn: () => getCurrentOrganizations(),
  staleTime: 60_000,
})

export async function readSession(queryClient: QueryClient) {
  const previous = queryClient.getQueryData(sessionQueryOptions.queryKey)
  // ensureQueryData returns even stale data. Recheck expired snapshots before
  // any loaders can consult resources from a different signed-in account.
  const snapshot = previous
    ? await queryClient.fetchQuery(sessionQueryOptions)
    : await queryClient.ensureQueryData(sessionQueryOptions)
  if (previous && previous.session?.user.id !== snapshot.session?.user.id) {
    queryClient.clear()
    queryClient.setQueryData(sessionQueryOptions.queryKey, snapshot)
    if (typeof window !== 'undefined') window.location.reload()
  }
  return snapshot
}

export async function requireSession(queryClient: QueryClient) {
  const { session } = await readSession(queryClient)
  if (!session) throw redirect({ to: '/login' })
  return session
}

export function isAdmin(role?: string | null) {
  return Boolean(role?.split(',').includes('admin'))
}

export function requireAdmin(role?: string | null) {
  if (!isAdmin(role)) throw redirect({ to: '/' })
}

export function canManage(org?: Pick<WorkspaceSummary, 'role'> | null) {
  return org?.role === 'owner' || org?.role === 'admin'
}

export function rememberWorkspace(id: string) {
  window.localStorage.setItem('oai_org_id', id)
  document.cookie = 'oai_org_id=' + encodeURIComponent(id) + '; Path=/; Max-Age=31536000; SameSite=Lax'
}

// The parent and child loaders run in parallel. Query deduplicates their
// organization read. A saved id is only a preference within this user's list.
export async function currentWorkspace(queryClient: QueryClient) {
  const organizations = await queryClient.ensureQueryData(organizationsQuery)
  const id = typeof window === 'undefined'
    ? queryClient.getQueryData(sessionQueryOptions.queryKey)?.organizationId
    : window.localStorage.getItem('oai_org_id')
  return organizations.find(org => org.id === id) ?? organizations[0] ?? null
}

export async function managerWorkspace(queryClient: QueryClient) {
  const org = await currentWorkspace(queryClient)
  if (!org || !canManage(org)) throw redirect({ to: '/' })
  return org
}
