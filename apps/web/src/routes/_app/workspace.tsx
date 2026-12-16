import { useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute, redirect, useHydrated, useNavigate } from '@tanstack/react-router'
import { Building2, Mail, Trash2, UserPlus, Users } from 'lucide-react'
import { useEffect, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { z } from 'zod'
import { LetterAvatar, TintedIcon } from '@/components/brand-icons'
import { PageHeader } from '@/components/page-header'
import { SettingsLinkDialog } from '@/components/settings-link-dialog'
import { SettingsPending } from '@/components/page-pending'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useToast } from '@/components/ui/toast'
import { canManage, currentWorkspace } from '@/lib/queries/session'
import { invitationsOptions, membersOptions } from '@/lib/queries/settings'
import { useWorkspace } from '@/lib/workspace'
import {
  createOrganizationInvitation, getInvitationLink, removeOrganizationMember, revokeOrganizationInvitation,
  updateOrganization, updateOrganizationMember,
} from '@/server/org.functions'

export const Route = createFileRoute('/_app/workspace')({
  validateSearch: z.object({ tab: z.enum(['general', 'members']).optional() }),
  loaderDeps: ({ search }) => ({ tab: search.tab }),
  loader: async ({ context: { queryClient }, deps }) => {
    const org = await currentWorkspace(queryClient)
    if (!org) throw redirect({ to: '/' })
    if (deps.tab !== 'members') return
    if (canManage(org)) void queryClient.prefetchQuery(invitationsOptions(org.id))
    await queryClient.ensureQueryData(membersOptions(org.id))
  },
  pendingComponent: SettingsPending,
  component: WorkspaceSettings,
})

function WorkspaceSettings() {
  const { t } = useTranslation()
  const { notify } = useToast()
  const navigate = useNavigate()
  const tab = Route.useSearch().tab ?? 'general'
  const { organizationId, activeOrganization, refreshOrganizations } = useWorkspace()
  const queryClient = useQueryClient()
  const manager = canManage(activeOrganization)
  const hydrated = useHydrated()
  const owner = activeOrganization?.role === 'owner'
  const [wsName, setWsName] = useState(activeOrganization?.name ?? '')
  const [wsSlug, setWsSlug] = useState(activeOrganization?.slug ?? '')
  const [inviteEmail, setInviteEmail] = useState('')
  const [inviteRole, setInviteRole] = useState<'admin' | 'member' | 'viewer'>('member')
  const [busy, setBusy] = useState(false)
  const [sharedLink, setSharedLink] = useState<string | null>(null)

  useEffect(() => {
    setWsName(activeOrganization?.name ?? '')
    setWsSlug(activeOrganization?.slug ?? '')
  }, [activeOrganization])
  const membersQuery = useQuery({ ...membersOptions(organizationId), enabled: Boolean(organizationId) && tab === 'members' })
  const invitationsQuery = useQuery({ ...invitationsOptions(organizationId), enabled: manager && tab === 'members' })
  const pendingInvitations =
    invitationsQuery.data?.filter((inv) => inv.status === 'pending' && inv.expiresAt > new Date()) ?? []

  async function saveWorkspace(event: FormEvent) {
    event.preventDefault()
    if (!organizationId || !manager) return
    setBusy(true)
    try {
      await updateOrganization({
        data: { organizationId, organization: { name: wsName.trim(), slug: wsSlug.trim().toLowerCase() } },
      })
      await refreshOrganizations()
      notify(t('common.savedSuccessfully'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  async function handleInvite(event: FormEvent) {
    event.preventDefault()
    if (!organizationId) return
    setBusy(true)
    try {
      const result = await createOrganizationInvitation({
        data: { organizationId, invitation: { email: inviteEmail.trim(), role: inviteRole } },
      })
      if (!result.ok) {
        switch (result.code) {
          case 'invitation_exists': return notify(t('invitation.errors.exists'), 'error')
          case 'already_member': return notify(t('invitation.errors.alreadyMember'), 'error')
          case 'invalid_email': return notify(t('invitation.errors.invalidEmail'), 'error')
          default: return notify(t('common.unexpectedError'), 'error')
        }
      }
      setInviteEmail('')
      void queryClient.invalidateQueries({ queryKey: ['org-invitations', organizationId] })
      setSharedLink(result.url)
    } catch {
      notify(t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  async function copyInvitationLink(invitationId: string) {
    if (!organizationId) return
    setBusy(true)
    try {
      const url = await getInvitationLink({ data: { organizationId, invitationId } })
      try {
        await navigator.clipboard.writeText(url)
        notify(t('common.copied'), 'success')
      } catch {
        setSharedLink(url)
      }
    } catch {
      notify(t('invitation.unavailable'), 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="workspace-page max-w-6xl animate-page-in" data-route="workspace">
      <PageHeader icon={Building2} title={t('nav.workspaceSettings')} description={t('settings.workspaceSubtitle')} />
      <Tabs value={tab} onValueChange={next => void navigate({
        to: '/workspace', search: next === 'members' ? { tab: next } : {}, replace: true,
      })}>
        <TabsList aria-label={t('nav.workspaceSettings')}>
          <TabsTrigger value="general"><Building2 className="size-4" />{t('settings.tabs.general')}</TabsTrigger>
          <TabsTrigger value="members"><Users className="size-4" />{t('settings.tabs.members')}</TabsTrigger>
        </TabsList>
        <TabsContent value="general">
          <Card>
            <CardHeader className="pb-4 border-b border-border/70">
              <div className="flex items-center gap-3">
                <TintedIcon icon={Building2} tone="primary" />
                <CardTitle>{t('settings.workspaceDetails')}</CardTitle>
              </div>
            </CardHeader>
            <CardContent className="pt-5">
              <form onSubmit={saveWorkspace} className="space-y-4 max-w-xl">
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="ws-name">{t('settings.workspaceName')}</Label>
                    <Input readOnly={!manager} id="ws-name" value={wsName} onChange={(e) => setWsName(e.target.value)} required />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="ws-slug">{t('settings.workspaceSlug')}</Label>
                    <Input readOnly={!manager} id="ws-slug" value={wsSlug} onChange={(e) => setWsSlug(e.target.value)} required />
                  </div>
                </div>
                {manager && (
                  <Button type="submit" size="sm" disabled={busy || !organizationId}>
                    {busy ? t('common.saving') : t('common.save')}
                  </Button>
                )}
              </form>
            </CardContent>
          </Card>
        </TabsContent>
        <TabsContent value="members">
          <Card>
            <CardHeader className="pb-4 border-b border-border/70">
              <div className="flex items-center gap-3">
                <TintedIcon icon={Users} tone="neutral" />
                <CardTitle>{t('settings.membersTitle')}</CardTitle>
              </div>
            </CardHeader>
            <CardContent className="pt-5 space-y-4">
              {manager && (
                <form noValidate onSubmit={handleInvite} className="flex flex-col sm:flex-row gap-2 rounded-xl border border-border/75 bg-muted/40 p-2.5">
                  <Input
                    type="email"
                    value={inviteEmail}
                    onChange={(e) => setInviteEmail(e.target.value)}
                    placeholder={t('settings.inviteEmail')}
                    aria-label={t('settings.inviteEmail')}
                    className="flex-1"
                    required
                  />
                  <Select value={inviteRole} onValueChange={(v) => setInviteRole(v as typeof inviteRole)}>
                    <SelectTrigger className="w-full sm:w-36">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {owner && <SelectItem value="admin">{t('settings.roles.admin')}</SelectItem>}
                      <SelectItem value="member">{t('settings.roles.member')}</SelectItem>
                      <SelectItem value="viewer">{t('settings.roles.viewer')}</SelectItem>
                    </SelectContent>
                  </Select>
                  <Button type="submit" size="sm" disabled={busy} className="h-9 rounded-xl shrink-0">
                    <UserPlus className="size-3.5" />
                    <span>{t('settings.inviteMember')}</span>
                  </Button>
                </form>
              )}

              <div className="divide-y divide-border/70 rounded-xl border border-border/80 overflow-hidden">
                {(membersQuery.data ?? []).map((m) => (
                  <div
                    key={m.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <LetterAvatar text={m.name} size="sm" />
                      <div className="min-w-0">
                        <p className="font-medium text-sm truncate">{m.name}</p>
                        <p className="font-mono text-2xs text-muted-foreground truncate">{m.userId}</p>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {owner || (manager && m.role !== 'admin' && m.role !== 'owner') ? (
                        <>
                          <Select
                            value={m.role}
                            onValueChange={async (role) => {
                              if (!organizationId) return
                              try {
                                await updateOrganizationMember({
                                  data: {
                                    organizationId,
                                    memberId: m.id,
                                    role: role as 'owner' | 'admin' | 'member' | 'viewer',
                                  },
                                })
                                void refreshOrganizations()
                                void queryClient.invalidateQueries({ queryKey: ['org-members', organizationId] })
                                notify(t('common.savedSuccessfully'), 'success')
                              } catch (err) {
                                notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
                              }
                            }}
                          >
                            <SelectTrigger className="h-8 w-28 text-xs rounded-lg">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {owner && <SelectItem value="owner">{t('settings.roles.owner')}</SelectItem>}
                              {owner && <SelectItem value="admin">{t('settings.roles.admin')}</SelectItem>}
                              <SelectItem value="member">{t('settings.roles.member')}</SelectItem>
                              <SelectItem value="viewer">{t('settings.roles.viewer')}</SelectItem>
                            </SelectContent>
                          </Select>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            className="hover:bg-destructive-soft"
                            aria-label={t('common.delete')}
                            onClick={async () => {
                              if (!organizationId) return
                              try {
                                await removeOrganizationMember({ data: { organizationId, memberId: m.id } })
                                void refreshOrganizations()
                                void queryClient.invalidateQueries({ queryKey: ['org-members', organizationId] })
                              } catch (err) {
                                notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
                              }
                            }}
                          >
                            <Trash2 className="size-3.5 text-destructive" />
                          </Button>
                        </>
                      ) : (
                        <Badge variant="secondary">
                          {m.role === 'owner' || m.role === 'admin' || m.role === 'member' || m.role === 'viewer'
                            ? t(`settings.roles.${m.role}`) : m.role}
                        </Badge>
                      )}
                    </div>
                  </div>
                ))}
              </div>

              {hydrated && manager && pendingInvitations.length > 0 && (
                <div className="space-y-2 pt-2">
                  <p className="eyebrow">{t('settings.pendingInvitations')}</p>
                  <div className="divide-y divide-border/70 rounded-xl border border-border/80 overflow-hidden">
                    {pendingInvitations.map((inv) => (
                      <div key={inv.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <TintedIcon icon={Mail} tone="warning" size="sm" />
                          <span className="min-w-0 break-all font-medium">{inv.email}</span>
                          <Badge variant="secondary">
                            {inv.role === 'admin' || inv.role === 'member' || inv.role === 'viewer'
                              ? t(`settings.roles.${inv.role}`)
                              : inv.role}
                          </Badge>
                        </div>
                        <div className="flex flex-wrap gap-1">
                          <Button variant="ghost" size="sm" disabled={busy} onClick={() => void copyInvitationLink(inv.id)}>
                            {t('invitation.copyLink')}
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="text-destructive hover:text-destructive hover:bg-destructive-soft"
                            onClick={async () => {
                              if (!organizationId) return
                              await revokeOrganizationInvitation({ data: { organizationId, invitationId: inv.id } })
                              void queryClient.invalidateQueries({ queryKey: ['org-invitations', organizationId] })
                            }}
                          >
                            {t('common.revoke')}
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
      <SettingsLinkDialog kind="invitation" url={sharedLink} onClose={() => setSharedLink(null)} />
    </div>
  )
}
