import { createContext, useContext, type RefObject } from 'react'

export type SessionUser = {
  id: string
  name: string
  email: string
  image: string | null | undefined
  locale: string | null | undefined
  theme: string | null | undefined
  timezone: string | null | undefined
  role: string | null
  twoFactorEnabled?: boolean
}

export type WorkspaceSummary = {
  id: string
  name: string
  slug: string
  logo: string | null
  createdAt: Date | string
  role: string
}

export type WorkspaceContextValue = {
  user: SessionUser
  organizations: WorkspaceSummary[]
  organizationId: string | null
  activeOrganization: WorkspaceSummary | null
  setOrganizationId: (id: string) => void
  mobileMenuButton: RefObject<HTMLButtonElement | null>
  openCreateWorkspace: () => void
  refreshOrganizations: () => Promise<void>
  isPlatformAdmin: boolean
  enhancedAvatar: boolean
}

export const WorkspaceContext = createContext<WorkspaceContextValue | null>(null)

export function useWorkspace(): WorkspaceContextValue {
  const ctx = useContext(WorkspaceContext)
  if (!ctx) throw new Error('useWorkspace must be used within WorkspaceContext')
  return ctx
}
