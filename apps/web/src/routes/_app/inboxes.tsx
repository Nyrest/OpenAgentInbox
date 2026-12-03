import { useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import { Mail, Plus, Shield, Sparkles, Trash2, Users } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { EmptyState, PageHeader } from '@/components/page-header'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { useToast } from '@/components/ui/toast'
import { useWorkspace } from '@/lib/workspace'
import { listDomains } from '@/server/domains.functions'
import {
  addInboxAccessRule,
  addInboxAlias,
  addInboxAutomationRule,
  createInbox,
  deleteInbox,
  listInboxAccessRules,
  listInboxAliases,
  listInboxAutomationRules,
  listInboxes,
  listInboxMembers,
  removeInboxAccessRule,
  removeInboxAlias,
  removeInboxAutomationRule,
  removeInboxMember,
  setInboxMember,
  updateInbox,
} from '@/server/inboxes.functions'
import { listInboxLabels } from '@/server/messages.functions'
import { listOrganizationMembers } from '@/server/org.functions'
import { listProviderConnections } from '@/server/providers.functions'

export const Route = createFileRoute('/_app/inboxes')({
  component: InboxesPage,
})

function InboxesPage() {
  const { t } = useTranslation()
  const { notify } = useToast()
  const { organizationId } = useWorkspace()
  const queryClient = useQueryClient()

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [newEmail, setNewEmail] = useState('')
  const [newDisplayName, setNewDisplayName] = useState('')
  const [newSignature, setNewSignature] = useState('')
  const [newDomainId, setNewDomainId] = useState<string>('none')
  const [newInboundId, setNewInboundId] = useState<string>('none')
  const [newOutboundId, setNewOutboundId] = useState<string>('none')
  const [busy, setBusy] = useState(false)

  const inboxesQuery = useQuery({
    queryKey: ['inboxes', organizationId],
    enabled: Boolean(organizationId),
    queryFn: () => listInboxes({ data: { organizationId: organizationId! } }),
  })

  const domainsQuery = useQuery({
    queryKey: ['domains', organizationId],
    enabled: Boolean(organizationId),
    queryFn: () => listDomains({ data: { organizationId: organizationId! } }),
  })

  const providersQuery = useQuery({
    queryKey: ['providers', organizationId],
    enabled: Boolean(organizationId),
    queryFn: () => listProviderConnections({ data: { organizationId: organizationId! } }),
  })

  const orgMembersQuery = useQuery({
    queryKey: ['org-members', organizationId],
    enabled: Boolean(organizationId),
    queryFn: () => listOrganizationMembers({ data: { organizationId: organizationId! } }),
  })

  const inboxes = inboxesQuery.data ?? []
  const activeInbox = inboxes.find((i) => i.id === selectedId) ?? inboxes[0] ?? null
  const domains = domainsQuery.data ?? []
  const providers = providersQuery.data ?? []
  const inboundProviders = providers.filter((p) => p.direction === 'inbound')
  const outboundProviders = providers.filter((p) => p.direction === 'outbound')

  async function handleCreate(event: FormEvent) {
    event.preventDefault()
    if (!organizationId) return
    setBusy(true)
    try {
      const created = await createInbox({
        data: {
          organizationId,
          inbox: {
            email: newEmail.trim(),
            displayName: newDisplayName.trim() || null,
            signature: newSignature.trim() || null,
            domainId: newDomainId === 'none' ? null : newDomainId,
            inboundProviderId: newInboundId === 'none' ? null : newInboundId,
            outboundProviderId: newOutboundId === 'none' ? null : newOutboundId,
          },
        },
      })
      void queryClient.invalidateQueries({ queryKey: ['inboxes', organizationId] })
      setSelectedId(created.id)
      setCreateOpen(false)
      setNewEmail('')
      setNewDisplayName('')
      setNewSignature('')
      notify(t('common.savedSuccessfully'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mx-auto max-w-6xl px-4 sm:px-6 py-6 space-y-6" data-route="inboxes">
      <PageHeader
        title={t('inboxes.title')}
        description={t('inboxes.subtitle')}
        actions={
          <Button size="sm" onClick={() => setCreateOpen(true)} disabled={!organizationId}>
            <Plus className="size-3.5" />
            <span>{t('inboxes.createButton')}</span>
          </Button>
        }
      />

      {inboxesQuery.isLoading ? (
        <div className="grid gap-4 lg:grid-cols-12">
          <Skeleton className="h-64 lg:col-span-4" />
          <Skeleton className="h-96 lg:col-span-8" />
        </div>
      ) : inboxes.length === 0 ? (
        <EmptyState
          icon={Mail}
          title={t('inboxes.emptyTitle')}
          description={t('inboxes.emptyHint')}
          action={
            <Button size="sm" onClick={() => setCreateOpen(true)}>
              <Plus className="size-3.5" />
              <span>{t('inboxes.createButton')}</span>
            </Button>
          }
        />
      ) : (
        <div className="grid gap-6 lg:grid-cols-12 items-start">
          {/* Inbox List */}
          <Card className="lg:col-span-4 py-2 gap-0">
            <div className="divide-y">
              {inboxes.map((inbox) => {
                const active = activeInbox?.id === inbox.id
                return (
                  <button
                    key={inbox.id}
                    type="button"
                    onClick={() => setSelectedId(inbox.id)}
                    className={`w-full text-left px-4 py-3 transition-colors cursor-pointer ${
                      active ? 'bg-accent' : 'hover:bg-muted/40'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-medium truncate">{inbox.email}</span>
                      <Badge variant={inbox.active ? 'success' : 'secondary'} className="text-[10px]">
                        {inbox.active ? t('common.active') : t('common.inactive')}
                      </Badge>
                    </div>
                    {inbox.displayName && (
                      <p className="text-xs text-muted-foreground truncate mt-0.5">{inbox.displayName}</p>
                    )}
                  </button>
                )
              })}
            </div>
          </Card>

          {/* Inbox Details */}
          {activeInbox && (
            <div className="lg:col-span-8">
              <InboxDetailPanel
                key={activeInbox.id}
                inbox={activeInbox}
                domains={domains}
                inboundProviders={inboundProviders}
                outboundProviders={outboundProviders}
                orgMembers={orgMembersQuery.data ?? []}
                onChanged={() => {
                  void queryClient.invalidateQueries({ queryKey: ['inboxes', organizationId] })
                }}
              />
            </div>
          )}
        </div>
      )}

      {/* Create Inbox Dialog */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('inboxes.createButton')}</DialogTitle>
            <DialogDescription>{t('inboxes.subtitle')}</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreate} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="inbox-email">{t('inboxes.emailAddress')}</Label>
              <Input
                id="inbox-email"
                type="email"
                value={newEmail}
                onChange={(e) => setNewEmail(e.target.value)}
                placeholder={t('inboxes.emailPlaceholder')}
                required
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="inbox-display">{t('inboxes.displayName')}</Label>
              <Input
                id="inbox-display"
                value={newDisplayName}
                onChange={(e) => setNewDisplayName(e.target.value)}
                placeholder={t('inboxes.displayNamePlaceholder')}
              />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label>{t('inboxes.inboundProvider')}</Label>
                <Select value={newInboundId} onValueChange={setNewInboundId}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">{t('inboxes.noProviderAssigned')}</SelectItem>
                    {inboundProviders.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label>{t('inboxes.outboundProvider')}</Label>
                <Select value={newOutboundId} onValueChange={setNewOutboundId}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">{t('inboxes.noProviderAssigned')}</SelectItem>
                    {outboundProviders.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="space-y-1.5">
              <Label>{t('inboxes.domain')}</Label>
              <Select value={newDomainId} onValueChange={setNewDomainId}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">{t('common.none')}</SelectItem>
                  {domains.map((d) => (
                    <SelectItem key={d.id} value={d.id}>
                      {d.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="inbox-sig">{t('inboxes.signature')}</Label>
              <Textarea
                id="inbox-sig"
                rows={3}
                value={newSignature}
                onChange={(e) => setNewSignature(e.target.value)}
                placeholder={t('inboxes.signaturePlaceholder')}
              />
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setCreateOpen(false)}>
                {t('common.cancel')}
              </Button>
              <Button type="submit" disabled={busy}>
                {busy ? t('common.creating') : t('common.create')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  )
}

function InboxDetailPanel({
  inbox,
  domains,
  inboundProviders,
  outboundProviders,
  orgMembers,
  onChanged,
}: {
  inbox: Awaited<ReturnType<typeof listInboxes>>[number]
  domains: Awaited<ReturnType<typeof listDomains>>
  inboundProviders: Awaited<ReturnType<typeof listProviderConnections>>
  outboundProviders: Awaited<ReturnType<typeof listProviderConnections>>
  orgMembers: Awaited<ReturnType<typeof listOrganizationMembers>>
  onChanged: () => void
}) {
  const { t } = useTranslation()
  const { notify } = useToast()
  const queryClient = useQueryClient()

  const [displayName, setDisplayName] = useState(inbox.displayName ?? '')
  const [signature, setSignature] = useState(inbox.signature ?? '')
  const [domainId, setDomainId] = useState(inbox.domainId ?? 'none')
  const [inboundProviderId, setInboundProviderId] = useState(inbox.inboundProviderId ?? 'none')
  const [outboundProviderId, setOutboundProviderId] = useState(inbox.outboundProviderId ?? 'none')
  const [saving, setSaving] = useState(false)

  // Sub-resources
  const membersQuery = useQuery({
    queryKey: ['inbox-members', inbox.id],
    queryFn: () => listInboxMembers({ data: { inboxId: inbox.id } }),
  })
  const aliasesQuery = useQuery({
    queryKey: ['inbox-aliases', inbox.id],
    queryFn: () => listInboxAliases({ data: { inboxId: inbox.id } }),
  })
  const accessQuery = useQuery({
    queryKey: ['inbox-access', inbox.id],
    queryFn: () => listInboxAccessRules({ data: { inboxId: inbox.id } }),
  })
  const automationQuery = useQuery({
    queryKey: ['inbox-automation', inbox.id],
    queryFn: () => listInboxAutomationRules({ data: { inboxId: inbox.id } }),
  })
  const labelsQuery = useQuery({
    queryKey: ['labels', inbox.id],
    queryFn: () => listInboxLabels({ data: { inboxId: inbox.id } }),
  })

  const [memberUserId, setMemberUserId] = useState('')
  const [memberPerm, setMemberPerm] = useState<'read' | 'send' | 'manage'>('send')
  const [aliasEmail, setAliasEmail] = useState('')
  const [accessAction, setAccessAction] = useState<'allow' | 'block'>('block')
  const [accessOp, setAccessOp] = useState<'receive' | 'send' | 'reply'>('receive')
  const [accessPattern, setAccessPattern] = useState('')

  const [ruleName, setRuleName] = useState('')
  const [ruleAction, setRuleAction] = useState<'forward' | 'reply' | 'label' | 'filter'>('forward')
  const [condFrom, setCondFrom] = useState('')
  const [condSubject, setCondSubject] = useState('')
  const [forwardTo, setForwardTo] = useState('')
  const [replySubject, setReplySubject] = useState('')
  const [replyBody, setReplyBody] = useState('')
  const [ruleLabelId, setRuleLabelId] = useState('')
  const [filterRead, setFilterRead] = useState(true)
  const [filterArchive, setFilterArchive] = useState(false)

  async function saveGeneral(event: FormEvent) {
    event.preventDefault()
    setSaving(true)
    try {
      await updateInbox({
        data: {
          inboxId: inbox.id,
          changes: {
            displayName: displayName.trim() || null,
            signature: signature.trim() || null,
            domainId: domainId === 'none' ? null : domainId,
            inboundProviderId: inboundProviderId === 'none' ? null : inboundProviderId,
            outboundProviderId: outboundProviderId === 'none' ? null : outboundProviderId,
          },
        },
      })
      onChanged()
      notify(t('common.savedSuccessfully'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete() {
    if (!window.confirm(t('inboxes.deleteConfirm', { email: inbox.email }))) return
    try {
      await deleteInbox({ data: { inboxId: inbox.id } })
      onChanged()
      notify(t('common.deletedSuccessfully'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    }
  }

  async function handleAddAutomation(event: FormEvent) {
    event.preventDefault()
    const conditions = {
      ...(condFrom.trim() ? { from: condFrom.trim() } : {}),
      ...(condSubject.trim() ? { subjectContains: condSubject.trim() } : {}),
    }
    try {
      if (ruleAction === 'forward') {
        await addInboxAutomationRule({
          data: { inboxId: inbox.id, rule: { name: ruleName.trim(), action: 'forward', conditions, options: { to: forwardTo.trim() } } },
        })
      } else if (ruleAction === 'reply') {
        await addInboxAutomationRule({
          data: {
            inboxId: inbox.id,
            rule: {
              name: ruleName.trim(),
              action: 'reply',
              conditions,
              options: { ...(replySubject.trim() ? { subject: replySubject.trim() } : {}), text: replyBody },
            },
          },
        })
      } else if (ruleAction === 'label') {
        await addInboxAutomationRule({
          data: { inboxId: inbox.id, rule: { name: ruleName.trim(), action: 'label', conditions, options: { labelId: ruleLabelId } } },
        })
      } else {
        await addInboxAutomationRule({
          data: {
            inboxId: inbox.id,
            rule: { name: ruleName.trim(), action: 'filter', conditions, options: { read: filterRead, archive: filterArchive } },
          },
        })
      }
      setRuleName('')
      setCondFrom('')
      setCondSubject('')
      setForwardTo('')
      setReplySubject('')
      setReplyBody('')
      void queryClient.invalidateQueries({ queryKey: ['inbox-automation', inbox.id] })
      notify(t('common.savedSuccessfully'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    }
  }

  return (
    <Card>
      <CardHeader className="flex-row items-start justify-between space-y-0 gap-2">
        <div className="min-w-0">
          <CardTitle className="text-base font-mono truncate">{inbox.email}</CardTitle>
          <CardDescription>{inbox.displayName || t('inboxes.displayNamePlaceholder')}</CardDescription>
        </div>
        <Button variant="ghost" size="icon-sm" onClick={handleDelete} aria-label={t('common.delete')}>
          <Trash2 className="size-4 text-destructive" />
        </Button>
      </CardHeader>

      <CardContent>
        <Tabs defaultValue="general">
          <TabsList>
            <TabsTrigger value="general">{t('inboxes.tabs.general')}</TabsTrigger>
            <TabsTrigger value="members">{t('inboxes.tabs.members')}</TabsTrigger>
            <TabsTrigger value="aliases">{t('inboxes.tabs.aliases')}</TabsTrigger>
            <TabsTrigger value="access">{t('inboxes.tabs.access')}</TabsTrigger>
            <TabsTrigger value="automation">{t('inboxes.tabs.automation')}</TabsTrigger>
          </TabsList>

          <TabsContent value="general">
            <form onSubmit={saveGeneral} className="space-y-4">
              <div className="space-y-1.5">
                <Label>{t('inboxes.displayName')}</Label>
                <Input value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
              </div>
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="space-y-1.5">
                  <Label>{t('inboxes.domain')}</Label>
                  <Select value={domainId} onValueChange={setDomainId}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">{t('common.none')}</SelectItem>
                      {domains.map((d) => (
                        <SelectItem key={d.id} value={d.id}>
                          {d.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label>{t('inboxes.inboundProvider')}</Label>
                  <Select value={inboundProviderId} onValueChange={setInboundProviderId}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">{t('inboxes.noProviderAssigned')}</SelectItem>
                      {inboundProviders.map((p) => (
                        <SelectItem key={p.id} value={p.id}>
                          {p.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label>{t('inboxes.outboundProvider')}</Label>
                  <Select value={outboundProviderId} onValueChange={setOutboundProviderId}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">{t('inboxes.noProviderAssigned')}</SelectItem>
                      {outboundProviders.map((p) => (
                        <SelectItem key={p.id} value={p.id}>
                          {p.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <div className="space-y-1.5">
                <Label>{t('inboxes.signature')}</Label>
                <Textarea rows={3} value={signature} onChange={(e) => setSignature(e.target.value)} />
              </div>
              <Button type="submit" size="sm" disabled={saving}>
                {saving ? t('common.saving') : t('common.save')}
              </Button>
            </form>
          </TabsContent>

          <TabsContent value="members" className="space-y-4">
            <p className="text-xs text-muted-foreground">{t('inboxes.membersHint')}</p>
            <div className="flex flex-col sm:flex-row gap-2">
              <Select value={memberUserId} onValueChange={setMemberUserId}>
                <SelectTrigger className="flex-1">
                  <SelectValue placeholder={t('inboxes.userId')} />
                </SelectTrigger>
                <SelectContent>
                  {orgMembers.map((m) => (
                    <SelectItem key={m.userId} value={m.userId}>
                      {m.name} ({t(`settings.roles.${m.role as 'owner' | 'admin' | 'member' | 'viewer'}`)})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select value={memberPerm} onValueChange={(v) => setMemberPerm(v as 'read' | 'send' | 'manage')}>
                <SelectTrigger className="w-40">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="read">{t('inboxes.permission.read')}</SelectItem>
                  <SelectItem value="send">{t('inboxes.permission.send')}</SelectItem>
                  <SelectItem value="manage">{t('inboxes.permission.manage')}</SelectItem>
                </SelectContent>
              </Select>
              <Button
                size="sm"
                disabled={!memberUserId}
                onClick={async () => {
                  try {
                    await setInboxMember({ data: { inboxId: inbox.id, member: { userId: memberUserId, permission: memberPerm } } })
                    void queryClient.invalidateQueries({ queryKey: ['inbox-members', inbox.id] })
                    notify(t('common.savedSuccessfully'), 'success')
                  } catch (err) {
                    notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
                  }
                }}
              >
                <Users className="size-3.5" />
                <span>{t('common.add')}</span>
              </Button>
            </div>

            <div className="divide-y rounded-md border">
              {(membersQuery.data ?? []).map((m) => (
                <div key={m.userId} className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
                  <div className="min-w-0">
                    <p className="font-medium truncate">{m.name}</p>
                    <p className="font-mono text-[11px] text-muted-foreground truncate">{m.userId}</p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <Badge variant="outline">{t(`inboxes.permission.${m.permission}`)}</Badge>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      onClick={async () => {
                        await removeInboxMember({ data: { inboxId: inbox.id, userId: m.userId } })
                        void queryClient.invalidateQueries({ queryKey: ['inbox-members', inbox.id] })
                      }}
                    >
                      <Trash2 className="size-3.5 text-destructive" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </TabsContent>

          <TabsContent value="aliases" className="space-y-4">
            <p className="text-xs text-muted-foreground">{t('inboxes.aliasesHint')}</p>
            <div className="flex gap-2">
              <Input
                type="email"
                value={aliasEmail}
                onChange={(e) => setAliasEmail(e.target.value)}
                placeholder={t('inboxes.aliasPlaceholder')}
              />
              <Button
                size="sm"
                disabled={!aliasEmail.trim()}
                onClick={async () => {
                  try {
                    await addInboxAlias({ data: { inboxId: inbox.id, alias: { email: aliasEmail.trim() } } })
                    setAliasEmail('')
                    void queryClient.invalidateQueries({ queryKey: ['inbox-aliases', inbox.id] })
                    notify(t('common.savedSuccessfully'), 'success')
                  } catch (err) {
                    notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
                  }
                }}
              >
                {t('common.add')}
              </Button>
            </div>
            <div className="divide-y rounded-md border">
              {(aliasesQuery.data ?? []).map((alias) => (
                <div key={alias.id} className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
                  <span className="font-mono">{alias.email}</span>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    onClick={async () => {
                      await removeInboxAlias({ data: { inboxId: inbox.id, aliasId: alias.id } })
                      void queryClient.invalidateQueries({ queryKey: ['inbox-aliases', inbox.id] })
                    }}
                  >
                    <Trash2 className="size-3.5 text-destructive" />
                  </Button>
                </div>
              ))}
            </div>
          </TabsContent>

          <TabsContent value="access" className="space-y-4">
            <p className="text-xs text-muted-foreground">{t('inboxes.accessHint')}</p>
            <div className="flex flex-col sm:flex-row gap-2">
              <Select value={accessAction} onValueChange={(v) => setAccessAction(v as 'allow' | 'block')}>
                <SelectTrigger className="w-28">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="allow">{t('inboxes.accessAction.allow')}</SelectItem>
                  <SelectItem value="block">{t('inboxes.accessAction.block')}</SelectItem>
                </SelectContent>
              </Select>
              <Select value={accessOp} onValueChange={(v) => setAccessOp(v as 'receive' | 'send' | 'reply')}>
                <SelectTrigger className="w-32">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="receive">{t('inboxes.accessOperation.receive')}</SelectItem>
                  <SelectItem value="send">{t('inboxes.accessOperation.send')}</SelectItem>
                  <SelectItem value="reply">{t('inboxes.accessOperation.reply')}</SelectItem>
                </SelectContent>
              </Select>
              <Input
                value={accessPattern}
                onChange={(e) => setAccessPattern(e.target.value)}
                placeholder={t('inboxes.patternPlaceholder')}
                className="flex-1"
              />
              <Button
                size="sm"
                disabled={!accessPattern.trim()}
                onClick={async () => {
                  try {
                    await addInboxAccessRule({
                      data: { inboxId: inbox.id, rule: { action: accessAction, operation: accessOp, pattern: accessPattern.trim() } },
                    })
                    setAccessPattern('')
                    void queryClient.invalidateQueries({ queryKey: ['inbox-access', inbox.id] })
                    notify(t('common.savedSuccessfully'), 'success')
                  } catch (err) {
                    notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
                  }
                }}
              >
                <Shield className="size-3.5" />
                <span>{t('common.add')}</span>
              </Button>
            </div>
            <div className="divide-y rounded-md border">
              {(accessQuery.data ?? []).map((r) => (
                <div key={r.id} className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
                  <div className="flex items-center gap-2 min-w-0">
                    <Badge variant={r.action === 'allow' ? 'success' : 'destructive'}>
                      {t(`inboxes.accessAction.${r.action}`)}
                    </Badge>
                    <Badge variant="outline">{t(`inboxes.accessOperation.${r.operation}`)}</Badge>
                    <span className="font-mono truncate">{r.pattern}</span>
                  </div>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    onClick={async () => {
                      await removeInboxAccessRule({ data: { inboxId: inbox.id, ruleId: r.id } })
                      void queryClient.invalidateQueries({ queryKey: ['inbox-access', inbox.id] })
                    }}
                  >
                    <Trash2 className="size-3.5 text-destructive" />
                  </Button>
                </div>
              ))}
            </div>
          </TabsContent>

          <TabsContent value="automation" className="space-y-4">
            <p className="text-xs text-muted-foreground">{t('inboxes.automationHint')}</p>
            <form onSubmit={handleAddAutomation} className="space-y-3 rounded-md border p-3.5 bg-muted/20">
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label>{t('inboxes.ruleName')}</Label>
                  <Input value={ruleName} onChange={(e) => setRuleName(e.target.value)} required />
                </div>
                <div className="space-y-1">
                  <Label>{t('common.actions')}</Label>
                  <Select value={ruleAction} onValueChange={(v) => setRuleAction(v as typeof ruleAction)}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="forward">{t('inboxes.ruleAction.forward')}</SelectItem>
                      <SelectItem value="reply">{t('inboxes.ruleAction.reply')}</SelectItem>
                      <SelectItem value="label">{t('inboxes.ruleAction.label')}</SelectItem>
                      <SelectItem value="filter">{t('inboxes.ruleAction.filter')}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label>{t('inboxes.conditionFrom')}</Label>
                  <Input value={condFrom} onChange={(e) => setCondFrom(e.target.value)} placeholder="@example.com" />
                </div>
                <div className="space-y-1">
                  <Label>{t('inboxes.conditionSubject')}</Label>
                  <Input value={condSubject} onChange={(e) => setCondSubject(e.target.value)} />
                </div>
              </div>

              {ruleAction === 'forward' && (
                <div className="space-y-1">
                  <Label>{t('inboxes.forwardTo')}</Label>
                  <Input type="email" value={forwardTo} onChange={(e) => setForwardTo(e.target.value)} required />
                </div>
              )}
              {ruleAction === 'reply' && (
                <div className="space-y-2">
                  <Input value={replySubject} onChange={(e) => setReplySubject(e.target.value)} placeholder={t('inboxes.replySubject')} />
                  <Textarea rows={3} value={replyBody} onChange={(e) => setReplyBody(e.target.value)} placeholder={t('inboxes.replyBody')} required />
                </div>
              )}
              {ruleAction === 'label' && (
                <Select value={ruleLabelId} onValueChange={setRuleLabelId}>
                  <SelectTrigger>
                    <SelectValue placeholder={t('inbox.labels')} />
                  </SelectTrigger>
                  <SelectContent>
                    {(labelsQuery.data ?? []).map((lbl) => (
                      <SelectItem key={lbl.id} value={lbl.id}>
                        {lbl.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
              {ruleAction === 'filter' && (
                <div className="flex flex-wrap gap-4 text-xs">
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <Checkbox checked={filterRead} onCheckedChange={(v) => setFilterRead(Boolean(v))} />
                    <span>{t('inboxes.markAsRead')}</span>
                  </label>
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <Checkbox checked={filterArchive} onCheckedChange={(v) => setFilterArchive(Boolean(v))} />
                    <span>{t('inboxes.archiveImmediately')}</span>
                  </label>
                </div>
              )}

              <Button type="submit" size="sm">
                <Sparkles className="size-3.5" />
                <span>{t('common.add')}</span>
              </Button>
            </form>

            <div className="divide-y rounded-md border">
              {(automationQuery.data ?? []).map((rule) => (
                <div key={rule.id} className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-medium truncate">{rule.name}</span>
                    <Badge variant="secondary">{t(`inboxes.ruleAction.${rule.action}`)}</Badge>
                  </div>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    onClick={async () => {
                      await removeInboxAutomationRule({ data: { inboxId: inbox.id, ruleId: rule.id } })
                      void queryClient.invalidateQueries({ queryKey: ['inbox-automation', inbox.id] })
                    }}
                  >
                    <Trash2 className="size-3.5 text-destructive" />
                  </Button>
                </div>
              ))}
            </div>
          </TabsContent>
        </Tabs>
      </CardContent>
    </Card>
  )
}
