import { InboxEmptyState } from '@/components/inbox-empty-state'
import { PlusAddressingHint } from '@/components/plus-addressing-hint'
import { PagePending } from '@/components/page-pending'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { hasMailService } from '@/lib/workspace-setup'
import { domainSummariesOptions, inboxesOptions, verifiedDomainsOptions } from '@/lib/queries/mail'
import { canManage, currentWorkspace } from '@/lib/queries/session'
import { membersOptions } from '@/lib/queries/settings'
import { queryOptions, useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute, Link, redirect, useNavigate } from '@tanstack/react-router'
import {
  ArrowRight,
  AtSign,
  Globe,
  Inbox,
  Layers,
  Mail,
  Plus,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Users,
  Wand2,
} from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { z } from 'zod'
import { LetterAvatar, StatusPulse, TintedIcon } from '@/components/brand-icons'
import { EmailAvatar } from '@/components/email-avatar'
import { EmptyState, PageHeader } from '@/components/page-header'
import { Badge } from '@/components/ui/badge'
import { ActionButton } from '@/components/action-button'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { useToast } from '@/components/ui/toast'
import { useWorkspace } from '@/lib/workspace'
import { getDomainSetup, listVerifiedDomainOptions } from '@/server/domains.functions'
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
import { labelsOptions } from '@/lib/queries/inbox'

const inboxesSearchSchema = z.object({
  manage: z.string().optional(),
  create: z.boolean().optional(),
  domainId: z.string().optional(),
})

export const Route = createFileRoute('/_app/inboxes')({
  validateSearch: inboxesSearchSchema,
  beforeLoad: ({ search }) => {
    if (search.manage && search.create !== undefined) {
      throw redirect({ to: '/inboxes', search: { manage: search.manage }, replace: true, resetScroll: false })
    }
  },
  loader: async ({ context: { queryClient } }) => {
    const org = await currentWorkspace(queryClient)
    if (!org) return
    await queryClient.ensureQueryData(inboxesOptions(org.id))
  },
  pendingComponent: PagePending,
  component: InboxesPage,
})

type Domain = Awaited<ReturnType<typeof listVerifiedDomainOptions>>[number]

const RANDOM_FIRST_NAMES = [
  'Atlas', 'Nova', 'Clara', 'Orion', 'Iris', 'Milo', 'Sora', 'Elena',
  'Theo', 'Maya', 'Leo', 'Aria', 'Julian', 'Nora', 'Kai', 'Lina',
] as const
const RANDOM_LAST_NAMES = [
  'Reid', 'Chen', 'Vega', 'Sato', 'Brooks', 'Park', 'Quinn', 'Lin',
  'Hayes', 'Kim', 'Cole', 'Ross', 'Shaw', 'Lane', 'Cruz', 'Ward',
] as const

function generateRandomDisplayName(): string {
  const bytes = new Uint8Array(2)
  crypto.getRandomValues(bytes)
  const first = RANDOM_FIRST_NAMES[bytes[0]! % RANDOM_FIRST_NAMES.length]!
  const last = RANDOM_LAST_NAMES[bytes[1]! % RANDOM_LAST_NAMES.length]!
  return `${first} ${last}`
}

function sanitizeLocalPart(raw: string): string {
  const trimmed = raw.trim()
  const atIndex = trimmed.indexOf('@')
  return (atIndex >= 0 ? trimmed.slice(0, atIndex) : trimmed).replace(/\s+/g, '')
}

function InboxAddressInput({
  id, value, onChange, placeholder, domain,
}: {
  id: string
  value: string
  onChange: (value: string) => void
  placeholder: string
  domain: string | { id: string; choices: Domain[]; onChange: (id: string) => void }
}) {
  const { t } = useTranslation()
  return (
    <div className="flex min-w-0 flex-1 flex-wrap items-center rounded-xl border border-input bg-card overflow-hidden focus-within:border-primary focus-within:ring-2 focus-within:ring-ring/25">
      <input
        id={id}
        aria-label={t('inboxes.address')}
        value={value}
        onChange={(event) => onChange(sanitizeLocalPart(event.target.value))}
        placeholder={placeholder}
        autoCapitalize="none"
        spellCheck={false}
        maxLength={64}
        className="h-9 flex-1 min-w-0 bg-transparent px-3.5 text-sm outline-none placeholder:text-muted-foreground/75"
        required
      />
      <div className={typeof domain === 'string'
        ? 'flex min-w-0 max-w-[55%] items-center'
        : 'flex w-full min-w-0 items-center border-t bg-muted/40 sm:w-auto sm:max-w-[55%] sm:border-t-0 sm:border-l'}>
        <span className="shrink-0 px-2 font-mono text-xs text-muted-foreground">@</span>
        {typeof domain === 'string' ? (
          <span title={domain} className="truncate border-l border-border/70 bg-muted/40 px-3 font-mono text-xs leading-9 text-muted-foreground">
            {domain}
          </span>
        ) : (
          <Select value={domain.id} onValueChange={domain.onChange}>
            <SelectTrigger aria-label={t('inboxes.domain')}
              className="h-auto min-h-9 min-w-0 rounded-none border-0 bg-transparent ps-0 text-left font-mono text-xs [overflow-wrap:anywhere] focus-visible:ring-0 [&>span]:line-clamp-none">
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="max-w-[calc(100vw-2rem)]">
              {domain.choices.map((choice) => (
                <SelectItem className="break-all" key={choice.id} value={choice.id}>{choice.name}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </div>
    </div>
  )
}

function InboxesPage() {
  const { t } = useTranslation()
  const { notify } = useToast()
  const navigate = useNavigate()
  const routeSearch = Route.useSearch()
  const { organizationId, activeOrganization, openCreateWorkspace } = useWorkspace()
  const manager = canManage(activeOrganization)
  const viewer = activeOrganization?.role === 'viewer'
  const queryClient = useQueryClient()

  const manageId = routeSearch.manage
  const createOpen = !manageId && manager && Boolean(routeSearch.create)
  const [newLocalPart, setNewLocalPart] = useState('')
  const [newDisplayName, setNewDisplayName] = useState('')
  const [newSignature, setNewSignature] = useState('')
  const [newDomainId, setNewDomainId] = useState('')
  const [newIsCatchAll, setNewIsCatchAll] = useState(false)
  const [busy, setBusy] = useState(false)

  const managing = !viewer && Boolean(manageId && organizationId)
  const inboxesQuery = useQuery(inboxesOptions(organizationId))
  const domainsQuery = useQuery({ ...domainSummariesOptions(organizationId), enabled: manager && !!organizationId })

  const inboxes = inboxesQuery.data ?? []
  const verifiedDomains = domainsQuery.data?.filter(hasMailService) ?? []
  const managedInbox = managing ? inboxes.find(i => i.id === manageId) : undefined
  const requestedDomain = newDomainId || routeSearch.domainId
  const selectedCreateDomain = requestedDomain
    ? verifiedDomains.find(domain => domain.id === requestedDomain)
    : verifiedDomains[0]
  const showPlus = selectedCreateDomain?.subaddressing && !!selectedCreateDomain.receiving
  const checkPlus = showPlus && selectedCreateDomain.receiving?.driver === 'cloudflare'
  const plusSettings = useQuery({
    queryKey: ['domains', organizationId, 'plus-settings', selectedCreateDomain?.id],
    queryFn: async () => {
      const setup = await getDomainSetup({ data: { organizationId: organizationId!, domainId: selectedCreateDomain!.id } })
      return setup.native
    },
    enabled: !!(createOpen && checkPlus),
    refetchOnMount: 'always',
    retry: false,
  })

  function closeCreate() {
    setNewDomainId('')
    void navigate({ to: '/inboxes', resetScroll: false, search: {}, replace: true })
  }

  function closeManage() {
    if (routeSearch.manage) {
      void navigate({ to: '/inboxes', resetScroll: false, search: {}, replace: true })
    }
  }

  async function handleCreate(event: FormEvent) {
    event.preventDefault()
    if (!manager || !organizationId || !selectedCreateDomain) return
    const localPart = sanitizeLocalPart(newLocalPart).toLowerCase()
    if (!localPart) return
    const resolvedDisplayName = newDisplayName.trim() || generateRandomDisplayName()

    setBusy(true)
    try {
      await createInbox({
        data: {
          organizationId,
          inbox: {
            localPart,
            displayName: resolvedDisplayName,
            signature: newSignature.trim() || null,
            domainId: selectedCreateDomain.id,
            isCatchAll: newIsCatchAll,
          },
        },
      })
      void queryClient.invalidateQueries({ queryKey: ['inboxes', organizationId] })
      closeCreate()
      setNewLocalPart('')
      setNewDisplayName('')
      setNewSignature('')
      setNewIsCatchAll(false)
      notify(t('common.savedSuccessfully'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  async function handleQuickDelete(inboxId: string, email: string) {
    if (!window.confirm(t('inboxes.deleteConfirm', { email }))) return
    try {
      await deleteInbox({ data: { inboxId } })
      if (manageId === inboxId) closeManage()
      void queryClient.invalidateQueries({ queryKey: ['inboxes', organizationId] })
      notify(t('common.deletedSuccessfully'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    }
  }

  const createAction = !organizationId ? (
    <Button size="sm" onClick={openCreateWorkspace}>{t('common.createWorkspace')}</Button>
  ) : !manager ? null : domainsQuery.isLoading || verifiedDomains.length ? (
    <Button size="sm" asChild>
      <Link to="/inboxes" search={{ create: true }} resetScroll={false}>
        <Plus className="size-3.5" />
        {t('dashboard.createInbox')}
      </Link>
    </Button>
  ) : (
    <Tooltip>
      <TooltipTrigger asChild>
        <span tabIndex={0}>
          <Button size="sm" disabled><Plus className="size-3.5" />{t('dashboard.createInbox')}</Button>
        </span>
      </TooltipTrigger>
      <TooltipContent>{t('inboxes.noVerifiedDomain')}</TooltipContent>
    </Tooltip>
  )

  return (
    <div className="workspace-page" data-route="inboxes">
      <PageHeader
        icon={Inbox}
        title={t('inboxes.title')}
        description={t('inboxes.subtitle')}
        actions={
          <>
            {inboxes.length > 0 && (
              <Button variant="outline" size="sm" asChild>
                <Link to="/inbox">
                  <Layers className="size-3.5" />
                  <span>{t('inboxes.openUnified')}</span>
                </Link>
              </Button>
            )}
            {createAction}
          </>
        }
      />

      {inboxesQuery.isLoading ? (
        <Skeleton className="h-64 w-full rounded-xl" />
      ) : inboxes.length === 0 ? (
        <InboxEmptyState />
      ) : (
        <Card className="overflow-hidden p-0">
          <Table>
            <TableHeader>
              <TableRow className="bg-muted/50 hover:bg-muted/50">
                <TableHead className="pl-5">{t('inboxes.emailAddress')}</TableHead>
                <TableHead>{t('common.status')}</TableHead>
                <TableHead className="text-right pr-5">{t('common.actions')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {inboxes.map((inbox) => (
                <TableRow
                  key={inbox.id}
                  onClick={() => void navigate({ to: '/inbox', search: { inboxId: inbox.id } })}
                  className="group cursor-pointer"
                >
                  <TableCell className="pl-5 py-3.5">
                    <div className="flex items-center gap-3 min-w-0">
                      <EmailAvatar email={inbox.email} text={inbox.displayName || inbox.email} size="sm" />
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 min-w-0">
                          <p className="text-sm font-medium text-foreground truncate">
                            {inbox.displayName || inbox.email}
                          </p>
                          {inbox.isCatchAll && (
                            <Badge variant="default" className="shrink-0">
                              {t('inboxes.catchAllBadge')}
                            </Badge>
                          )}
                        </div>
                        <p className="font-mono text-xs text-muted-foreground truncate">{inbox.email}</p>
                      </div>
                    </div>
                  </TableCell>
                  <TableCell>
                    <StatusPulse
                      tone={inbox.active ? 'healthy' : 'neutral'}
                      label={inbox.active ? t('common.active') : t('common.inactive')}
                    />
                  </TableCell>
                  <TableCell className="text-right pr-5">
                    <div className="inline-flex items-center justify-end gap-1" onClick={(e) => e.stopPropagation()}>
                      <Button variant="outline" size="sm" className="h-8 gap-1" asChild>
                        <Link to="/inbox" search={{ inboxId: inbox.id }}>
                          <span>{t('inboxes.openMailbox')}</span>
                          <ArrowRight className="size-3.5" />
                        </Link>
                      </Button>
                      {!viewer && (
                        <>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            title={t('inboxes.manageSettings')}
                            aria-label={t('inboxes.manageSettings')}
                            onClick={() => void navigate({ to: '/inboxes', search: { manage: inbox.id }, resetScroll: false })}
                          >
                            <SlidersHorizontal className="size-3.5" />
                          </Button>
                          <ActionButton
                            variant="ghost"
                            size="icon-sm"
                            className="hover:bg-destructive-soft"
                            title={t('common.delete')}
                            aria-label={t('common.delete')}
                            onClick={() => handleQuickDelete(inbox.id, inbox.email)}
                          >
                            <Trash2 className="size-3.5 text-destructive" />
                          </ActionButton>
                        </>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}

      {/* Inbox Management Modal (General, Permissions, Aliases, Allow & Block, Automation) */}
      <Dialog open={Boolean(managedInbox)} onOpenChange={(open) => !open && closeManage()}>
        <DialogContent padded={false} className="top-[5dvh] max-h-[90dvh] max-w-3xl translate-y-0 origin-top">
          {managedInbox && (
            <InboxSettingsModalContent
              key={managedInbox.id}
              inbox={managedInbox}
              organizationId={organizationId!}
              onChanged={() => {
                void queryClient.invalidateQueries({ queryKey: ['inboxes', organizationId] })
              }}
              onDelete={() => handleQuickDelete(managedInbox.id, managedInbox.email)}
              onClose={closeManage}
            />
          )}
        </DialogContent>
      </Dialog>

      {/* Create Inbox Modal with Live Sender Preview */}
      <Dialog open={createOpen} onOpenChange={open => { if (!open) closeCreate() }}>
        <DialogContent padded={false} className="max-w-xl">
          <DialogHeader
            className="shrink-0 border-b px-6 py-4"
            icon={<TintedIcon icon={Mail} tone="primary" />}
          >
            <DialogTitle>{t('inboxes.createButton')}</DialogTitle>
            <DialogDescription>{t('inboxes.subtitle')}</DialogDescription>
          </DialogHeader>
          {domainsQuery.isLoading ? (
            <DialogBody><Skeleton className="h-40 w-full rounded-xl" /></DialogBody>
          ) : domainsQuery.isError && !selectedCreateDomain ? (
            <DialogBody>
              <p className="text-sm text-destructive">{t('common.unexpectedError')}</p>
            </DialogBody>
          ) : !selectedCreateDomain ? (
            <DialogBody>
              <EmptyState
                icon={Globe}
                title={t('inboxes.noVerifiedDomain')}
                action={(
                  <Button asChild>
                    <Link to="/domains" search={{ add: true }}>{t('inboxes.goToDomains')}</Link>
                  </Button>
                )}
              />
            </DialogBody>
          ) : (
            <form onSubmit={handleCreate} className="flex min-h-0 flex-1 flex-col">
              <DialogBody className="min-h-0">
                {/* Live Sender Preview Pill */}
                <div className="flex items-center gap-3 rounded-xl border border-primary/20 bg-accent/40 px-3.5 py-2.5">
                  <LetterAvatar text={newDisplayName || newLocalPart || 'A'} size="sm" />
                  <div className="min-w-0">
                    <p className="text-xs font-semibold truncate">
                      {newDisplayName.trim() || t('inboxes.displayNameAutoPlaceholder')}
                    </p>
                    <p className="font-mono text-2xs text-muted-foreground truncate">
                      &lt;{sanitizeLocalPart(newLocalPart) || t('inboxes.emailLocalPartPlaceholder')}@{selectedCreateDomain.name}&gt;
                    </p>
                  </div>
                </div>

                <div className="space-y-3.5">
                  <div className="space-y-1.5">
                    <Label htmlFor="inbox-local-part">
                      {t('inboxes.address')}
                      <span className="text-destructive ml-0.5">*</span>
                    </Label>
                    <InboxAddressInput
                      id="inbox-local-part"
                      value={newLocalPart}
                      onChange={setNewLocalPart}
                      placeholder={t('inboxes.emailLocalPartPlaceholder')}
                      domain={{ id: selectedCreateDomain.id, choices: verifiedDomains, onChange: setNewDomainId }}
                    />
                    {showPlus && (!checkPlus || plusSettings.data) && (
                      <PlusAddressingHint domain={selectedCreateDomain.name} native={checkPlus ? plusSettings.data! : []}
                        name={sanitizeLocalPart(newLocalPart) || t('inboxes.emailLocalPartPlaceholder')} />
                    )}
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <Label htmlFor="inbox-display">{t('inboxes.displayName')}</Label>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-6 px-2 text-2xs text-primary"
                        onClick={() => setNewDisplayName(generateRandomDisplayName())}
                      >
                        <Wand2 className="size-3" />
                        <span>{t('inboxes.generateName')}</span>
                      </Button>
                    </div>
                    <Input
                      id="inbox-display"
                      value={newDisplayName}
                      onChange={(e) => setNewDisplayName(e.target.value)}
                      placeholder={t('inboxes.displayNameAutoPlaceholder')}
                    />
                  </div>
                </div>

                <div className="flex items-start justify-between gap-4 rounded-xl border border-border/80 bg-muted/25 px-4 py-3">
                  <div className="min-w-0 space-y-0.5 [overflow-wrap:anywhere]">
                    <Label htmlFor="inbox-catch-all" className="text-sm font-medium">
                      {t('inboxes.catchAll', { domain: selectedCreateDomain.name })}
                    </Label>
                    <p className="text-xs text-muted-foreground">{t('inboxes.catchAllHint')}</p>
                  </div>
                  <Switch
                    id="inbox-catch-all"
                    checked={newIsCatchAll}
                    onCheckedChange={setNewIsCatchAll}
                    className="mt-0.5 shrink-0"
                  />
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
              </DialogBody>
              <DialogFooter className="shrink-0 flex-row flex-wrap justify-end border-t bg-muted/40 px-6 py-3.5">
                <Button type="button" variant="outline" size="sm" onClick={closeCreate}>
                  {t('common.cancel')}
                </Button>
                <Button type="submit" size="sm" loading={busy}>
                  {t('common.create')}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}

function InboxSettingsModalContent({
  inbox,
  organizationId,
  onChanged,
  onDelete,
  onClose,
}: {
  inbox: Awaited<ReturnType<typeof listInboxes>>[number]
  organizationId: string
  onChanged: () => void
  onDelete: () => Promise<void>
  onClose: () => void
}) {
  const { t } = useTranslation()
  const { notify } = useToast()
  const queryClient = useQueryClient()

  const [inboxLocalPart = '', inboxDomainPart = ''] = inbox.email.split('@')
  const [localPart, setLocalPart] = useState(inboxLocalPart)
  const [displayName, setDisplayName] = useState(inbox.displayName ?? '')
  const [signature, setSignature] = useState(inbox.signature ?? '')
  const [isCatchAll, setIsCatchAll] = useState(Boolean(inbox.isCatchAll))
  const [saving, setSaving] = useState(false)
  const [savingAlias, setSavingAlias] = useState(false)
  const [savingAutomation, setSavingAutomation] = useState(false)

  const [tab, setTab] = useState('general')
  const members = queryOptions({
    queryKey: ['inbox-members', inbox.id],
    queryFn: () => listInboxMembers({ data: { inboxId: inbox.id } }),
  })
  const aliases = queryOptions({
    queryKey: ['inbox-aliases', inbox.id],
    queryFn: () => listInboxAliases({ data: { inboxId: inbox.id } }),
  })
  const access = queryOptions({
    queryKey: ['inbox-access', inbox.id],
    queryFn: () => listInboxAccessRules({ data: { inboxId: inbox.id } }),
  })
  const automation = queryOptions({
    queryKey: ['inbox-automation', inbox.id],
    queryFn: () => listInboxAutomationRules({ data: { inboxId: inbox.id } }),
  })
  const labels = labelsOptions(inbox.id)
  const workspaceMembers = membersOptions(organizationId)
  const domains = verifiedDomainsOptions(organizationId)
  const membersQuery = useQuery({ ...members, enabled: tab === 'members' })
  const orgMembersQuery = useQuery({ ...workspaceMembers, enabled: tab === 'members' })
  const aliasesQuery = useQuery({ ...aliases, enabled: tab === 'aliases' })
  const domainsQuery = useQuery({ ...domains, enabled: tab === 'aliases' })
  const accessQuery = useQuery({ ...access, enabled: tab === 'access' })
  const automationQuery = useQuery({ ...automation, enabled: tab === 'automation' })
  const labelsQuery = useQuery({ ...labels, enabled: tab === 'automation' })
  const orgMembers = orgMembersQuery.data ?? []
  const verifiedDomains = domainsQuery.data ?? []

  const [memberUserId, setMemberUserId] = useState('')
  const [memberPerm, setMemberPerm] = useState<'read' | 'send' | 'manage'>('send')
  const [aliasLocalPart, setAliasLocalPart] = useState('')
  const [aliasDomainId, setAliasDomainId] = useState(inbox.domainId)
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

  const selectedAliasDomain = verifiedDomains.find((domain) => domain.id === aliasDomainId) ?? verifiedDomains[0]

  async function saveGeneral(event: FormEvent) {
    event.preventDefault()
    const nextLocalPart = localPart.toLowerCase()
    if (!nextLocalPart) return
    setSaving(true)
    try {
      await updateInbox({
        data: {
          inboxId: inbox.id,
          changes: {
            ...(nextLocalPart !== inboxLocalPart ? { localPart: nextLocalPart } : {}),
            displayName: displayName.trim() || null,
            signature: signature.trim() || null,
            isCatchAll,
          },
        },
      })
      setLocalPart(nextLocalPart)
      onChanged()
      notify(t('common.savedSuccessfully'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setSaving(false)
    }
  }

  async function handleAddAutomation(event: FormEvent) {
    event.preventDefault()
    if (savingAutomation) return
    setSavingAutomation(true)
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
    } finally {
      setSavingAutomation(false)
    }
  }

  return (
    <>
      <div className="border-b px-6 py-4">
        <DialogHeader icon={<EmailAvatar email={inbox.email} text={inbox.displayName || inbox.email} size="md" />}>
          <DialogTitle className="font-mono text-base">{inbox.email}</DialogTitle>
          <DialogDescription>{inbox.displayName || t('inboxes.displayNamePlaceholder')}</DialogDescription>
        </DialogHeader>
      </div>

      <DialogBody className="[scrollbar-gutter:stable]">
        <Tabs value={tab} onValueChange={setTab}>
          <TabsList>
            <TabsTrigger value="general" className="gap-1.5">
              <SlidersHorizontal className="size-3.5" />
              <span>{t('inboxes.tabs.general')}</span>
            </TabsTrigger>
            <TabsTrigger value="members" className="gap-1.5" prefetch={() => {
              void queryClient.prefetchQuery(members)
              void queryClient.prefetchQuery(workspaceMembers)
            }}>
              <Users className="size-3.5" />
              <span>{t('inboxes.tabs.members')}</span>
            </TabsTrigger>
            <TabsTrigger value="aliases" className="gap-1.5" prefetch={() => {
              void queryClient.prefetchQuery(aliases)
              void queryClient.prefetchQuery(domains)
            }}>
              <AtSign className="size-3.5" />
              <span>{t('inboxes.tabs.aliases')}</span>
            </TabsTrigger>
            <TabsTrigger value="access" className="gap-1.5" prefetch={() => {
              void queryClient.prefetchQuery(access)
            }}>
              <Shield className="size-3.5" />
              <span>{t('inboxes.tabs.access')}</span>
            </TabsTrigger>
            <TabsTrigger value="automation" className="gap-1.5" prefetch={() => {
              void queryClient.prefetchQuery(automation)
              void queryClient.prefetchQuery(labels)
            }}>
              <Sparkles className="size-3.5" />
              <span>{t('inboxes.tabs.automation')}</span>
            </TabsTrigger>
          </TabsList>

          <TabsContent value="general">
            <form onSubmit={saveGeneral} className="space-y-4">
              <div className="space-y-1.5">
                <Label>{t('inboxes.displayName')}</Label>
                <Input value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="edit-inbox-local-part">{t('inboxes.address')}</Label>
                <InboxAddressInput
                  id="edit-inbox-local-part"
                  value={localPart}
                  onChange={setLocalPart}
                  placeholder={t('inboxes.emailLocalPartPlaceholder')}
                  domain={inboxDomainPart}
                />
              </div>
              <div className="flex items-start justify-between gap-4 rounded-xl border border-border/80 bg-muted/25 px-4 py-3">
                <div className="space-y-0.5">
                  <Label htmlFor="edit-inbox-catch-all" className="text-sm font-medium">
                    {t('inboxes.catchAll', { domain: inboxDomainPart })}
                  </Label>
                  <p className="text-xs text-muted-foreground">{t('inboxes.catchAllHint')}</p>
                </div>
                <Switch
                  id="edit-inbox-catch-all"
                  checked={isCatchAll}
                  onCheckedChange={setIsCatchAll}
                  className="mt-0.5 shrink-0"
                />
              </div>
              <div className="space-y-1.5">
                <Label>{t('inboxes.signature')}</Label>
                <Textarea rows={3} value={signature} onChange={(e) => setSignature(e.target.value)} />
              </div>
              <Button type="submit" size="sm" loading={saving}>
                {t('common.save')}
              </Button>
            </form>
          </TabsContent>

          <TabsContent value="members" className="space-y-4"
            loading={membersQuery.isLoading || orgMembersQuery.isLoading}
            failed={membersQuery.isLoadingError || orgMembersQuery.isLoadingError}>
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
              <ActionButton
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
              </ActionButton>
            </div>

            <div className="space-y-1.5">
              {(membersQuery.data ?? []).map((m) => (
                <div key={m.userId} className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <LetterAvatar text={m.name} size="xs" />
                    <div className="min-w-0">
                      <p className="font-semibold truncate">{m.name}</p>
                      <p className="font-mono text-2xs text-muted-foreground truncate">{m.userId}</p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <Badge variant="default">{t(`inboxes.permission.${m.permission}`)}</Badge>
                    <ActionButton
                      variant="ghost"
                      size="icon-sm"
                      onClick={async () => {
                        await removeInboxMember({ data: { inboxId: inbox.id, userId: m.userId } })
                        void queryClient.invalidateQueries({ queryKey: ['inbox-members', inbox.id] })
                      }}
                    >
                      <Trash2 className="size-3.5 text-destructive" />
                    </ActionButton>
                  </div>
                </div>
              ))}
            </div>
          </TabsContent>

          <TabsContent value="aliases" className="space-y-4"
            loading={aliasesQuery.isLoading || domainsQuery.isLoading}
            failed={aliasesQuery.isLoadingError || domainsQuery.isLoadingError}>
            <p className="text-xs text-muted-foreground">{t('inboxes.aliasesHint')}</p>
            {selectedAliasDomain && (
              <form
                className="flex flex-col sm:flex-row gap-2"
                onSubmit={async (event) => {
                  event.preventDefault()
                  if (!aliasLocalPart || savingAlias) return
                  setSavingAlias(true)
                  try {
                    await addInboxAlias({
                      data: {
                        inboxId: inbox.id,
                        alias: { domainId: selectedAliasDomain.id, localPart: aliasLocalPart.toLowerCase() },
                      },
                    })
                    setAliasLocalPart('')
                    void queryClient.invalidateQueries({ queryKey: ['inbox-aliases', inbox.id] })
                    notify(t('common.savedSuccessfully'), 'success')
                  } catch (err) {
                    notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
                  } finally {
                    setSavingAlias(false)
                  }
                }}
              >
                <InboxAddressInput
                  id="inbox-alias-local-part"
                  value={aliasLocalPart}
                  onChange={setAliasLocalPart}
                  placeholder={t('inboxes.aliasNamePlaceholder')}
                  domain={{ id: selectedAliasDomain.id, choices: verifiedDomains, onChange: setAliasDomainId }}
                />
                <Button type="submit" size="sm" className="h-9 rounded-xl shrink-0" loading={savingAlias} disabled={!aliasLocalPart}>
                  {t('common.add')}
                </Button>
              </form>
            )}
            <div className="space-y-1.5">
              {(aliasesQuery.data ?? []).map((alias) => (
                <div key={alias.id} className="flex items-center justify-between gap-2 rounded-xl border border-border/80 px-3.5 py-2 text-xs">
                  <span className="font-mono font-medium">{alias.email}</span>
                  <ActionButton
                    variant="ghost"
                    size="icon-sm"
                    onClick={async () => {
                      await removeInboxAlias({ data: { inboxId: inbox.id, aliasId: alias.id } })
                      void queryClient.invalidateQueries({ queryKey: ['inbox-aliases', inbox.id] })
                    }}
                  >
                    <Trash2 className="size-3.5 text-destructive" />
                  </ActionButton>
                </div>
              ))}
            </div>
          </TabsContent>

          <TabsContent value="access" className="space-y-4"
            loading={accessQuery.isLoading}
            failed={accessQuery.isLoadingError}>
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
              <ActionButton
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
              </ActionButton>
            </div>
            <div className="space-y-1.5">
              {(accessQuery.data ?? []).map((r) => (
                <div key={r.id} className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs">
                  <div className="flex items-center gap-2 min-w-0">
                    <Badge variant={r.action === 'allow' ? 'success' : 'destructive'}>
                      {t(`inboxes.accessAction.${r.action}`)}
                    </Badge>
                    <Badge variant="outline">{t(`inboxes.accessOperation.${r.operation}`)}</Badge>
                    <span className="font-mono truncate">{r.pattern}</span>
                  </div>
                  <ActionButton
                    variant="ghost"
                    size="icon-sm"
                    onClick={async () => {
                      await removeInboxAccessRule({ data: { inboxId: inbox.id, ruleId: r.id } })
                      void queryClient.invalidateQueries({ queryKey: ['inbox-access', inbox.id] })
                    }}
                  >
                    <Trash2 className="size-3.5 text-destructive" />
                  </ActionButton>
                </div>
              ))}
            </div>
          </TabsContent>

          <TabsContent value="automation" className="space-y-4"
            loading={automationQuery.isLoading || labelsQuery.isLoading}
            failed={automationQuery.isLoadingError || labelsQuery.isLoadingError}>
            <p className="text-xs text-muted-foreground">{t('inboxes.automationHint')}</p>
            <form onSubmit={handleAddAutomation} className="space-y-3 rounded-lg border bg-muted/50 p-4">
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

              <Button type="submit" size="sm" loading={savingAutomation}>
                <Sparkles className="size-3.5" />
                <span>{t('common.add')}</span>
              </Button>
            </form>

            <div className="space-y-1.5">
              {(automationQuery.data ?? []).map((rule) => (
                <div key={rule.id} className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-semibold truncate">{rule.name}</span>
                    <Badge variant="secondary">{t(`inboxes.ruleAction.${rule.action}`)}</Badge>
                  </div>
                  <ActionButton
                    variant="ghost"
                    size="icon-sm"
                    onClick={async () => {
                      await removeInboxAutomationRule({ data: { inboxId: inbox.id, ruleId: rule.id } })
                      void queryClient.invalidateQueries({ queryKey: ['inbox-automation', inbox.id] })
                    }}
                  >
                    <Trash2 className="size-3.5 text-destructive" />
                  </ActionButton>
                </div>
              ))}
            </div>
          </TabsContent>
        </Tabs>
      </DialogBody>

      <DialogFooter className="border-t bg-muted/40 px-6 py-3.5 sm:justify-between">
        <ActionButton
          type="button"
          variant="ghost"
          size="sm"
          className="text-destructive hover:text-destructive hover:bg-destructive/10"
          onClick={onDelete}
        >
          <Trash2 className="size-3.5" />
          <span>{t('common.delete')}</span>
        </ActionButton>
        <div className="flex items-center gap-2">
          <Button type="button" variant="outline" size="sm" asChild>
            <Link to="/inbox" search={{ inboxId: inbox.id }}>
              <span>{t('inboxes.openMailbox')}</span>
              <ArrowRight className="size-3.5" />
            </Link>
          </Button>
          <Button type="button" size="sm" onClick={onClose}>
            {t('common.close')}
          </Button>
        </div>
      </DialogFooter>
    </>
  )
}
