import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute, Link, Outlet, redirect, useNavigate, useRouterState } from '@tanstack/react-router'
import {
  BarChart3,
  BookOpen,
  Building2,
  ChevronsUpDown,
  Globe,
  Inbox,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Menu,
  PenSquare,
  Plug,
  Plus,
  Settings,
  Sparkles,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { BrandLogo, LetterAvatar, TintedIcon } from '@/components/brand-icons'
import { EmailAvatar } from '@/components/email-avatar'
import { LanguageSwitcher, ThemeSwitcher } from '@/components/preference-controls'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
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
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet'
import { useToast } from '@/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { authClient } from '@/lib/auth-client'
import { systemSettingsQuery } from '@/lib/system-settings'
import { cn } from '@/lib/utils'
import { WorkspaceContext, type WorkspaceSummary } from '@/lib/workspace'
import { getCurrentOrganizations, getCurrentSession } from '@/server/auth.functions'
import { createOrganization } from '@/server/org.functions'
import { getSystemSettings } from '@/server/system-settings.functions'

export const Route = createFileRoute('/_app')({
  beforeLoad: async () => {
    const session = await getCurrentSession()
    if (!session) throw redirect({ to: '/login' })
    return { session }
  },
  loader: async ({ context }) => {
    const [organizations, systemSettings] = await Promise.all([getCurrentOrganizations(), getSystemSettings()])
    return { session: context.session, organizations, systemSettings }
  },
  component: AuthenticatedApp,
})

function AuthenticatedApp() {
  const { session } = Route.useLoaderData()
  return <AccountApp key={session.user.id} />
}

function AccountApp() {
  const [queryClient] = useState(() => new QueryClient())
  return <QueryClientProvider client={queryClient}><AppShell /></QueryClientProvider>
}

type NavItem = {
  to: '/' | '/inboxes' | '/providers' | '/domains' | '/metrics' | '/developer' | '/settings'
  key:
    | 'nav.dashboard'
    | 'nav.inboxes'
    | 'nav.providers'
    | 'nav.domains'
    | 'nav.metrics'
    | 'nav.developer'
    | 'nav.settings'
  icon: typeof LayoutDashboard
  exact: boolean
  extraPrefixes?: readonly string[]
}

const NAV_GROUPS: readonly {
  groupKey: 'nav.groups.mail' | 'nav.groups.infrastructure' | 'nav.groups.platform' | 'nav.groups.workspace'
  items: readonly NavItem[]
}[] = [
  {
    groupKey: 'nav.groups.mail',
    items: [
      { to: '/', key: 'nav.dashboard', icon: LayoutDashboard, exact: true },
      { to: '/inboxes', key: 'nav.inboxes', icon: Inbox, exact: false, extraPrefixes: ['/inbox'] },
    ],
  },
  {
    groupKey: 'nav.groups.infrastructure',
    items: [
      { to: '/providers', key: 'nav.providers', icon: Plug, exact: false },
      { to: '/domains', key: 'nav.domains', icon: Globe, exact: false },
    ],
  },
  {
    groupKey: 'nav.groups.platform',
    items: [
      { to: '/metrics', key: 'nav.metrics', icon: BarChart3, exact: false },
      { to: '/developer', key: 'nav.developer', icon: KeyRound, exact: false },
    ],
  },
  {
    groupKey: 'nav.groups.workspace',
    items: [{ to: '/settings', key: 'nav.settings', icon: Settings, exact: false }],
  },
]

function AppShell() {
  const { t } = useTranslation()
  const { notify } = useToast()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  const { session, organizations: initialOrgs, systemSettings } = Route.useLoaderData()
  const { data: { enhancedAvatar } } = useQuery({ ...systemSettingsQuery, initialData: systemSettings, refetchInterval: 30_000 })

  const [organizations, setOrganizations] = useState<WorkspaceSummary[]>(initialOrgs)
  const [organizationId, setOrganizationIdState] = useState<string | null>(() => initialOrgs[0]?.id ?? null)
  const [mobileOpen, setMobileOpen] = useState(false)
  const [collapsed, setCollapsed] = useState(false)
  const [createOrgOpen, setCreateOrgOpen] = useState(false)
  const [orgName, setOrgName] = useState('')
  const [orgSlug, setOrgSlug] = useState('')
  const [creatingOrg, setCreatingOrg] = useState(false)

  useEffect(() => {
    if (typeof window === 'undefined') return
    if (window.localStorage.getItem('oai_sidebar_collapsed') === '1') {
      setCollapsed(true)
    }
  }, [])

  const toggleCollapsed = useCallback(() => {
    setCollapsed((prev) => {
      const next = !prev
      if (typeof window !== 'undefined') {
        window.localStorage.setItem('oai_sidebar_collapsed', next ? '1' : '0')
      }
      return next
    })
  }, [])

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
    const result = await authClient.signOut()
    if (result.error) {
      notify(t('common.unexpectedError'), 'error')
      return
    }
    queryClient.clear()
    await navigate({ to: '/login' })
  }

  function renderSidebar(compact: boolean) {
    return (
      <div className="flex h-full flex-col overflow-x-hidden">
        {/* Brand + Workspace Switcher + Compose CTA */}
        <div className={cn('space-y-3', compact ? 'p-2.5 flex flex-col items-center' : 'p-4')}>
          <div className={cn('flex items-center w-full', compact ? 'justify-center' : 'gap-2.5 px-1')}>
            <Link to="/" onClick={() => setMobileOpen(false)} className="flex items-center gap-2.5 min-w-0 group">
              <BrandLogo size="sm" />
              {!compact && (
                <span className="block font-bold text-sm tracking-tight text-foreground truncate">
                  {t('app.name')}
                </span>
              )}
            </Link>
          </div>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              {compact ? (
                <button
                  type="button"
                  title={activeOrganization?.name ?? t('common.noWorkspace')}
                  aria-label={activeOrganization?.name ?? t('common.noWorkspace')}
                  className="inline-flex size-10 items-center justify-center rounded-xl border border-border/80 bg-background/60 transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer"
                >
                  <LetterAvatar text={activeOrganization?.name ?? 'W'} size="xs" />
                </button>
              ) : (
                <button
                  type="button"
                  className="w-full flex items-center justify-between gap-2 rounded-xl border border-border/80 bg-background/60 px-2.5 py-2 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <LetterAvatar text={activeOrganization?.name ?? 'W'} size="xs" />
                    <span className="truncate text-xs font-semibold text-foreground">
                      {activeOrganization?.name ?? t('common.noWorkspace')}
                    </span>
                  </div>
                  <ChevronsUpDown className="size-3.5 text-muted-foreground shrink-0" />
                </button>
              )}
            </DropdownMenuTrigger>
            <DropdownMenuContent className="w-56" align="start" side={compact ? 'right' : 'bottom'}>
              <DropdownMenuLabel>{t('nav.workspace')}</DropdownMenuLabel>
              {organizations.map((org) => (
                <DropdownMenuItem
                  key={org.id}
                  onSelect={() => setOrganizationId(org.id)}
                  className={org.id === activeOrganization?.id ? 'bg-accent font-medium text-accent-foreground' : undefined}
                >
                  <LetterAvatar text={org.name} size="xs" />
                  <span className="truncate">{org.name}</span>
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => setCreateOrgOpen(true)}>
                <Plus className="size-3.5 text-primary" />
                <span>{t('common.createWorkspace')}</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          {compact ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button size="icon" className="size-10 rounded-xl" asChild>
                  <Link
                    to="/inbox"
                    search={{ compose: true }}
                    onClick={() => setMobileOpen(false)}
                    aria-label={t('dashboard.composeEmail')}
                  >
                    <PenSquare className="size-4" />
                  </Link>
                </Button>
              </TooltipTrigger>
              <TooltipContent side="right">{t('dashboard.composeEmail')}</TooltipContent>
            </Tooltip>
          ) : (
            <Button size="sm" className="w-full h-9 rounded-xl justify-center" asChild>
              <Link to="/inbox" search={{ compose: true }} onClick={() => setMobileOpen(false)}>
                <PenSquare className="size-3.5" />
                <span>{t('dashboard.composeEmail')}</span>
              </Link>
            </Button>
          )}
        </div>

        {/* Grouped Navigation */}
        <nav
          className={cn('flex-1 overflow-y-auto py-1', compact ? 'px-2 space-y-2' : 'px-3 space-y-4')}
          aria-label={t('nav.menu')}
        >
          {NAV_GROUPS.map((group, gIdx) => (
            <div key={group.groupKey} className="space-y-1">
              {compact ? (
                gIdx > 0 && <div className="mx-2 my-1.5 h-px bg-sidebar-border" />
              ) : (
                <p className="eyebrow px-3 pb-0.5">
                  {t(group.groupKey)}
                </p>
              )}
              <div className="space-y-0.5">
                {group.items.map((item) => {
                  const Icon = item.icon
                  const active = item.exact
                    ? pathname === item.to
                    : pathname.startsWith(item.to) ||
                      Boolean(item.extraPrefixes?.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)))

                  const linkNode = (
                    <Link
                      key={item.to}
                      to={item.to}
                      onClick={() => setMobileOpen(false)}
                      aria-label={t(item.key)}
                      aria-current={active ? 'page' : undefined}
                      className={cn(
                        'group relative flex items-center rounded-xl text-sm font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                        compact ? 'justify-center size-10 mx-auto' : 'gap-2.5 px-3 py-2',
                        active
                          ? 'bg-sidebar-accent text-sidebar-accent-foreground font-semibold'
                          : 'text-muted-foreground hover:bg-muted/80 hover:text-foreground',
                      )}
                    >
                      <Icon
                        aria-hidden="true"
                        className={cn(
                          'size-4 shrink-0',
                          active ? 'text-sidebar-accent-foreground' : 'text-muted-foreground group-hover:text-foreground',
                        )}
                      />
                      {!compact && <span className="truncate">{t(item.key)}</span>}
                    </Link>
                  )

                  if (!compact) return linkNode

                  return (
                    <Tooltip key={item.to}>
                      <TooltipTrigger asChild>{linkNode}</TooltipTrigger>
                      <TooltipContent side="right">{t(item.key)}</TooltipContent>
                    </Tooltip>
                  )
                })}
              </div>
            </div>
          ))}
        </nav>

        {/* Footer Utilities */}
        <div className={cn('border-t border-sidebar-border', compact ? 'p-2.5 space-y-2 flex flex-col items-center' : 'p-3.5 space-y-2.5')}>
          {isPlatformAdmin &&
            (compact ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Link
                    to="/setup"
                    onClick={() => setMobileOpen(false)}
                    aria-label={t('nav.setup')}
                    className="inline-flex size-9 items-center justify-center rounded-xl text-muted-foreground transition-colors hover:bg-muted/80 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    <Sparkles className="size-4 text-primary" />
                  </Link>
                </TooltipTrigger>
                <TooltipContent side="right">{t('nav.setup')}</TooltipContent>
              </Tooltip>
            ) : (
              <Link
                to="/setup"
                onClick={() => setMobileOpen(false)}
                className="flex items-center gap-2.5 rounded-xl px-3 py-2 text-sm font-medium text-muted-foreground transition-colors hover:bg-muted/80 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <Sparkles className="size-4 shrink-0 text-primary" />
                <span className="truncate">{t('nav.setup')}</span>
                <BookOpen className="size-3.5 ml-auto shrink-0 opacity-70" />
              </Link>
            ))}

          <div className={cn('flex items-center gap-1', compact ? 'flex-col' : 'justify-between px-1')}>
            <LanguageSwitcher compact={compact} />
            <ThemeSwitcher compact />
          </div>

          {compact ? (
            <div className="flex flex-col items-center gap-1.5">
              <Tooltip>
                <TooltipTrigger asChild>
                  <Link
                    to="/settings"
                    search={{ tab: 'preferences' }}
                    onClick={() => setMobileOpen(false)}
                    aria-label={session.user.name}
                    className="rounded-full p-0.5 transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    <EmailAvatar email={session.user.email} text={session.user.name || session.user.email} size="sm" />
                  </Link>
                </TooltipTrigger>
                <TooltipContent side="right">{session.user.name}</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    onClick={handleSignOut}
                    className="size-9 rounded-xl"
                    aria-label={t('common.signOut')}
                  >
                    <LogOut className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="right">{t('common.signOut')}</TooltipContent>
              </Tooltip>
            </div>
          ) : (
            <div className="flex items-center justify-between gap-1.5 rounded-xl px-1 py-0.5">
              <Link
                to="/settings"
                search={{ tab: 'preferences' }}
                onClick={() => setMobileOpen(false)}
                className="flex items-center gap-2.5 min-w-0 flex-1 rounded-xl px-1.5 py-1.5 transition-colors hover:bg-muted/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <EmailAvatar email={session.user.email} text={session.user.name || session.user.email} size="sm" />
                <div className="min-w-0">
                  <p className="text-xs font-semibold truncate text-foreground">{session.user.name}</p>
                  <p className="text-2xs text-muted-foreground truncate">{session.user.email}</p>
                </div>
              </Link>
              <Button
                variant="ghost"
                size="icon-sm"
                onClick={handleSignOut}
                title={t('common.signOut')}
                aria-label={t('common.signOut')}
                className="shrink-0"
              >
                <LogOut className="size-3.5" />
              </Button>
            </div>
          )}
        </div>
      </div>
    )
  }

  const ctxValue = useMemo(
    () => ({
      user: session.user,
      organizations,
      organizationId: activeOrganization?.id ?? null,
      activeOrganization,
      setOrganizationId,
      refreshOrganizations,
      isPlatformAdmin,
      enhancedAvatar,
    }),
    [session.user, organizations, activeOrganization, setOrganizationId, refreshOrganizations, isPlatformAdmin, enhancedAvatar],
  )

  return (
    <WorkspaceContext.Provider value={ctxValue}>
      <div className="min-h-screen flex bg-background">
        {/* Elevated Desktop Sidebar — toggle collapse by clicking the right edge */}
        <aside
          data-collapsed={collapsed ? 'true' : 'false'}
          className={cn(
            'hidden lg:flex lg:flex-col lg:fixed lg:inset-y-0 border-r border-sidebar-border bg-sidebar text-sidebar-foreground sidebar-elevated transition-[width] duration-200 ease-out z-30',
            collapsed ? 'lg:w-[72px]' : 'lg:w-64',
          )}
        >
          {renderSidebar(collapsed)}

          {/* Full-height interactive right edge rail for collapsing/expanding */}
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={toggleCollapsed}
                aria-label={collapsed ? t('nav.expandSidebar') : t('nav.collapseSidebar')}
                aria-expanded={!collapsed}
                className="group/edge absolute inset-y-0 -right-2 z-40 flex w-4 cursor-ew-resize items-center justify-center focus-visible:outline-none"
              >
                <span
                  aria-hidden="true"
                  className="h-full w-0.5 rounded-full bg-transparent transition-colors duration-150 group-hover/edge:bg-primary/50 group-focus-visible/edge:bg-primary"
                />
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute top-1/2 -translate-y-1/2 h-9 w-1.5 rounded-full bg-border opacity-0 transition-all duration-150 group-hover/edge:opacity-100 group-hover/edge:bg-primary group-focus-visible/edge:opacity-100"
                />
              </button>
            </TooltipTrigger>
            <TooltipContent side="right">
              {collapsed ? t('nav.expandSidebar') : t('nav.collapseSidebar')}
            </TooltipContent>
          </Tooltip>
        </aside>

        {/* Mobile Drawer (Always Expanded) */}
        <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
          <SheetContent side="left" className="p-0">
            <SheetTitle className="sr-only">{t('nav.menu')}</SheetTitle>
            {renderSidebar(false)}
          </SheetContent>
        </Sheet>

        {/* Main Column */}
        <div
          className={cn(
            'flex-1 flex flex-col min-w-0 transition-[padding] duration-200 ease-out',
            collapsed ? 'lg:pl-[72px]' : 'lg:pl-64',
          )}
        >
          {/* Mobile Header */}
          <header className="lg:hidden sticky top-0 z-30 flex items-center justify-between gap-2 h-14 px-3 border-b bg-card/90 backdrop-blur-md">
            <div className="flex items-center gap-2 min-w-0">
              <Button variant="ghost" size="icon-sm" onClick={() => setMobileOpen(true)} aria-label={t('nav.menu')}>
                <Menu className="size-4" />
              </Button>
              <BrandLogo size="sm" />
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

      {/* Create Workspace Modal */}
      <Dialog open={createOrgOpen} onOpenChange={setCreateOrgOpen}>
        <DialogContent padded={false}>
          <DialogHeader
            className="border-b px-6 py-4"
            icon={<TintedIcon icon={Building2} tone="primary" />}
          >
            <DialogTitle>{t('common.createWorkspace')}</DialogTitle>
            <DialogDescription>{t('settings.workspaceDetails')}</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreateOrg}>
            <DialogBody>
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
                  placeholder="Acme Support"
                  required
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="new-org-slug">{t('settings.workspaceSlug')}</Label>
                <Input
                  id="new-org-slug"
                  className="font-mono text-xs"
                  value={orgSlug}
                  onChange={(e) => setOrgSlug(e.target.value)}
                  placeholder="acme-support"
                  required
                />
              </div>
            </DialogBody>
            <DialogFooter className="border-t bg-muted/40 px-6 py-3.5">
              <Button type="button" variant="outline" size="sm" onClick={() => setCreateOrgOpen(false)}>
                {t('common.cancel')}
              </Button>
              <Button type="submit" size="sm" disabled={creatingOrg}>
                {creatingOrg ? t('common.creating') : t('common.create')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </WorkspaceContext.Provider>
  )
}
