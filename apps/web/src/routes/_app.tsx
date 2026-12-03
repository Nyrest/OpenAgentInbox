import { createFileRoute, Link, Outlet, redirect, useNavigate, useRouterState } from '@tanstack/react-router'
import {
  BarChart3,
  BookOpen,
  ChevronsUpDown,
  Globe,
  Inbox,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Mail,
  Menu,
  Plug,
  Plus,
  Settings,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { LanguageSwitcher, ThemeSwitcher } from '@/components/preference-controls'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Separator } from '@/components/ui/separator'
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet'
import { useToast } from '@/components/ui/toast'
import { authClient } from '@/lib/auth-client'
import { WorkspaceContext, type WorkspaceSummary } from '@/lib/workspace'
import { getCurrentOrganizations, getCurrentSession } from '@/server/auth.functions'
import { createOrganization } from '@/server/org.functions'

export const Route = createFileRoute('/_app')({
  beforeLoad: async () => {
    const session = await getCurrentSession()
    if (!session) throw redirect({ to: '/login' })
    return { session }
  },
  loader: async ({ context }) => {
    const organizations = await getCurrentOrganizations()
    return { session: context.session, organizations }
  },
  component: AppShell,
})

const NAV_ITEMS = [
  { to: '/', key: 'nav.dashboard', icon: LayoutDashboard, exact: true },
  { to: '/inbox', key: 'nav.inbox', icon: Inbox, exact: false },
  { to: '/inboxes', key: 'nav.inboxes', icon: Mail, exact: false },
  { to: '/domains', key: 'nav.domains', icon: Globe, exact: false },
  { to: '/providers', key: 'nav.providers', icon: Plug, exact: false },
  { to: '/metrics', key: 'nav.metrics', icon: BarChart3, exact: false },
  { to: '/developer', key: 'nav.developer', icon: KeyRound, exact: false },
  { to: '/settings', key: 'nav.settings', icon: Settings, exact: false },
] as const

function AppShell() {
  const { t } = useTranslation()
  const { notify } = useToast()
  const navigate = useNavigate()
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  const { session, organizations: initialOrgs } = Route.useLoaderData()

  const [organizations, setOrganizations] = useState<WorkspaceSummary[]>(initialOrgs)
  const [organizationId, setOrganizationIdState] = useState<string | null>(() => initialOrgs[0]?.id ?? null)
  const [mobileOpen, setMobileOpen] = useState(false)
  const [createOrgOpen, setCreateOrgOpen] = useState(false)
  const [orgName, setOrgName] = useState('')
  const [orgSlug, setOrgSlug] = useState('')
  const [creatingOrg, setCreatingOrg] = useState(false)

  useEffect(() => {
    if (typeof window === 'undefined' || organizations.length === 0) return
    const saved = window.localStorage.getItem('oai_org_id')
    if (saved && organizations.some((o) => o.id === saved)) {
      setOrganizationIdState(saved)
    } else if (!organizationId || !organizations.some((o) => o.id === organizationId)) {
      setOrganizationIdState(organizations[0]!.id)
    }
  }, [organizations, organizationId])

  const setOrganizationId = useCallback((id: string) => {
    setOrganizationIdState(id)
    if (typeof window !== 'undefined') window.localStorage.setItem('oai_org_id', id)
  }, [])

  const refreshOrganizations = useCallback(async () => {
    const next = await getCurrentOrganizations()
    setOrganizations(next)
  }, [])

  const activeOrganization = useMemo(
    () => organizations.find((o) => o.id === organizationId) ?? organizations[0] ?? null,
    [organizations, organizationId],
  )

  const isPlatformAdmin = Boolean(session.user.role?.split(',').includes('admin'))

  async function handleCreateOrg(event: FormEvent) {
    event.preventDefault()
    setCreatingOrg(true)
    try {
      const created = await createOrganization({ data: { name: orgName.trim(), slug: orgSlug.trim().toLowerCase() } })
      await refreshOrganizations()
      setOrganizationId(created.id)
      setOrgName('')
      setOrgSlug('')
      setCreateOrgOpen(false)
      notify(t('common.savedSuccessfully'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setCreatingOrg(false)
    }
  }

  async function handleSignOut() {
    await authClient.signOut()
    await navigate({ to: '/login' })
  }

  const sidebarContent = (
    <div className="flex h-full flex-col">
      {/* Brand + Workspace Switcher */}
      <div className="p-3 space-y-2.5">
        <div className="flex items-center gap-2 px-1.5 py-0.5 font-semibold text-sm tracking-tight">
          <div className="flex size-6 items-center justify-center rounded-md bg-primary text-primary-foreground">
            <Mail className="size-3.5" />
          </div>
          <span className="truncate">{t('app.name')}</span>
        </div>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="sm" className="w-full justify-between font-normal bg-background">
              <span className="truncate text-xs font-medium">
                {activeOrganization?.name ?? t('common.noWorkspace')}
              </span>
              <ChevronsUpDown className="size-3.5 opacity-60 shrink-0" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent className="w-56" align="start">
            <DropdownMenuLabel>{t('nav.workspace')}</DropdownMenuLabel>
            {organizations.map((org) => (
              <DropdownMenuItem
                key={org.id}
                onSelect={() => setOrganizationId(org.id)}
                className={org.id === activeOrganization?.id ? 'bg-accent font-medium' : undefined}
              >
                <span className="truncate">{org.name}</span>
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => setCreateOrgOpen(true)}>
              <Plus className="size-3.5" />
              <span>{t('common.createWorkspace')}</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <Separator />

      {/* Main Navigation */}
      <nav className="flex-1 overflow-y-auto p-2 space-y-0.5" aria-label={t('nav.menu')}>
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon
          const active = item.exact ? pathname === item.to : pathname.startsWith(item.to)
          return (
            <Link
              key={item.to}
              to={item.to}
              onClick={() => setMobileOpen(false)}
              className={`flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm transition-colors ${
                active
                  ? 'bg-sidebar-accent text-sidebar-accent-foreground font-medium'
                  : 'text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground'
              }`}
            >
              <Icon className="size-4 shrink-0" />
              <span className="truncate">{t(item.key)}</span>
            </Link>
          )
        })}
      </nav>

      <Separator />

      {/* Footer Utilities */}
      <div className="p-2.5 space-y-2">
        {isPlatformAdmin && (
          <Link
            to="/setup"
            onClick={() => setMobileOpen(false)}
            className="flex items-center gap-2 rounded-md px-2.5 py-1.5 text-xs text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground transition-colors"
          >
            <BookOpen className="size-3.5 shrink-0" />
            <span className="truncate">{t('nav.setup')}</span>
          </Link>
        )}

        <div className="flex items-center justify-between gap-1 px-1">
          <LanguageSwitcher />
          <ThemeSwitcher compact />
        </div>

        <div className="flex items-center justify-between gap-2 rounded-md border bg-background px-2.5 py-2">
          <div className="min-w-0">
            <p className="text-xs font-medium truncate">{session.user.name}</p>
            <p className="text-[11px] text-muted-foreground truncate">{session.user.email}</p>
          </div>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={handleSignOut}
            title={t('common.signOut')}
            aria-label={t('common.signOut')}
          >
            <LogOut className="size-3.5" />
          </Button>
        </div>
      </div>
    </div>
  )

  const ctxValue = useMemo(
    () => ({
      user: session.user,
      organizations,
      organizationId: activeOrganization?.id ?? null,
      activeOrganization,
      setOrganizationId,
      refreshOrganizations,
      isPlatformAdmin,
    }),
    [session.user, organizations, activeOrganization, setOrganizationId, refreshOrganizations, isPlatformAdmin],
  )

  return (
    <WorkspaceContext.Provider value={ctxValue}>
      <div className="min-h-screen flex bg-background">
        {/* Desktop Sidebar */}
        <aside className="hidden lg:flex lg:w-60 lg:flex-col lg:fixed lg:inset-y-0 border-r bg-sidebar text-sidebar-foreground">
          {sidebarContent}
        </aside>

        {/* Mobile Drawer */}
        <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
          <SheetContent side="left" className="p-0">
            <SheetTitle className="sr-only">{t('nav.menu')}</SheetTitle>
            {sidebarContent}
          </SheetContent>
        </Sheet>

        {/* Main Column */}
        <div className="flex-1 flex flex-col min-w-0 lg:pl-60">
          {/* Mobile Header */}
          <header className="lg:hidden sticky top-0 z-30 flex items-center justify-between gap-2 h-14 px-3 border-b bg-background/95 backdrop-blur">
            <div className="flex items-center gap-2 min-w-0">
              <Button variant="ghost" size="icon-sm" onClick={() => setMobileOpen(true)} aria-label={t('nav.menu')}>
                <Menu className="size-4" />
              </Button>
              <span className="font-semibold text-sm truncate">{activeOrganization?.name ?? t('app.name')}</span>
            </div>
            <div className="flex items-center gap-1">
              <LanguageSwitcher compact />
              <ThemeSwitcher compact />
            </div>
          </header>

          <main className="flex-1 min-w-0">
            <Outlet />
          </main>
        </div>
      </div>

      {/* Create Workspace Dialog */}
      <Dialog open={createOrgOpen} onOpenChange={setCreateOrgOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('common.createWorkspace')}</DialogTitle>
            <DialogDescription>{t('settings.workspaceDetails')}</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreateOrg} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="new-org-name">{t('settings.workspaceName')}</Label>
              <Input
                id="new-org-name"
                value={orgName}
                onChange={(e) => {
                  const val = e.target.value
                  setOrgName(val)
                  setOrgSlug(val.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''))
                }}
                required
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="new-org-slug">{t('settings.workspaceSlug')}</Label>
              <Input id="new-org-slug" value={orgSlug} onChange={(e) => setOrgSlug(e.target.value)} required />
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setCreateOrgOpen(false)}>
                {t('common.cancel')}
              </Button>
              <Button type="submit" disabled={creatingOrg}>
                {creatingOrg ? t('common.creating') : t('common.create')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </WorkspaceContext.Provider>
  )
}
