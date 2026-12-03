import { formatDate, formatNumber, formatTime } from '@openagentinbox/i18n'
import { useHotkey } from '@tanstack/react-hotkeys'
import { useDebouncedValue } from '@tanstack/react-pacer'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import { useVirtualizer } from '@tanstack/react-virtual'
import {
  Archive,
  ArrowLeft,
  Clock,
  Download,
  Forward,
  Inbox as InboxIcon,
  Keyboard,
  Mail,
  MailOpen,
  Paperclip,
  PenSquare,
  Plus,
  Reply,
  ReplyAll,
  Search,
  Sparkles,
  Star,
  Tag,
  Trash2,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { z } from 'zod'
import { ComposeDialog, type ComposeMode } from '@/components/compose-dialog'
import { EmptyState } from '@/components/page-header'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Separator } from '@/components/ui/separator'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { useToast } from '@/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { usePreferences } from '@/lib/preferences'
import { useWorkspace } from '@/lib/workspace'
import {
  cancelScheduledMessage,
  deleteDraft,
  getDraft,
  listDrafts,
  listScheduledMessages,
} from '@/server/drafts.functions'
import { listInboxes } from '@/server/inboxes.functions'
import {
  createInboxLabel,
  getMessage,
  getThread,
  listInboxLabels,
  listMessages,
  setMessageLabel,
  updateMessageState,
} from '@/server/messages.functions'
import { searchMessages } from '@/server/search.functions'

const inboxSearchSchema = z.object({
  inboxId: z.string().optional(),
  messageId: z.string().optional(),
  compose: z.boolean().optional(),
})

export const Route = createFileRoute('/_app/inbox')({
  validateSearch: inboxSearchSchema,
  component: UnifiedInboxPage,
})

type InboxView = 'inbox' | 'unread' | 'starred' | 'archived' | 'drafts' | 'scheduled'

type ListRow = {
  id: string
  inboxId: string
  threadId: string | null
  fromAddress: string
  fromName: string | null
  subject: string
  direction: 'inbound' | 'outbound'
  status?: string
  readAt?: Date | string | null
  archivedAt?: Date | string | null
  starred?: boolean
  messageAt: Date | string
  snippet?: string
}

function UnifiedInboxPage() {
  const { t } = useTranslation()
  const { notify } = useToast()
  const { locale, timezone } = usePreferences()
  const { organizationId } = useWorkspace()
  const queryClient = useQueryClient()
  const routeSearch = Route.useSearch()

  const [selectedInboxId, setSelectedInboxId] = useState<string>(routeSearch.inboxId ?? 'all')
  const [view, setView] = useState<InboxView>('inbox')
  const [searchInput, setSearchInput] = useState('')
  const [debouncedQuery] = useDebouncedValue(searchInput.trim(), { wait: 300 })
  const [enhancedSearch, setEnhancedSearch] = useState(false)
  const [selectedLocator, setSelectedLocator] = useState<{ inboxId: string; messageId: string } | null>(
    routeSearch.inboxId && routeSearch.messageId
      ? { inboxId: routeSearch.inboxId, messageId: routeSearch.messageId }
      : null,
  )
  const [composeOpen, setComposeOpen] = useState(Boolean(routeSearch.compose))
  const [composeMode, setComposeMode] = useState<ComposeMode>({ kind: 'new' })
  const [newLabelName, setNewLabelName] = useState('')

  const searchInputRef = useRef<HTMLInputElement>(null)
  const listScrollRef = useRef<HTMLDivElement>(null)

  const inboxesQuery = useQuery({
    queryKey: ['inboxes', organizationId],
    queryFn: () => listInboxes({ data: { organizationId: organizationId ?? undefined } }),
  })
  const inboxes = inboxesQuery.data ?? []

  const effectiveInboxId = selectedInboxId === 'all' ? undefined : selectedInboxId

  const messagesQuery = useQuery({
    queryKey: ['messages', effectiveInboxId, view],
    enabled: view !== 'drafts' && view !== 'scheduled' && !debouncedQuery,
    queryFn: () =>
      listMessages({
        data: {
          inboxId: effectiveInboxId,
          unread: view === 'unread' ? true : undefined,
          starred: view === 'starred' ? true : undefined,
          archived: view === 'archived' ? true : undefined,
          limit: 50,
        },
      }),
  })

  const searchQuery = useQuery({
    queryKey: ['search', organizationId, effectiveInboxId, debouncedQuery, enhancedSearch],
    enabled: Boolean(debouncedQuery),
    queryFn: () =>
      searchMessages({
        data: {
          query: debouncedQuery,
          inboxId: effectiveInboxId,
          organizationId: organizationId ?? undefined,
          enhanced_search: enhancedSearch,
          limit: 50,
        },
      }),
  })

  const draftsQuery = useQuery({
    queryKey: ['drafts', effectiveInboxId],
    enabled: view === 'drafts' && Boolean(effectiveInboxId),
    queryFn: () => listDrafts({ data: { inboxId: effectiveInboxId!, limit: 50 } }),
  })

  const scheduledQuery = useQuery({
    queryKey: ['scheduled', effectiveInboxId],
    enabled: view === 'scheduled' && Boolean(effectiveInboxId),
    queryFn: () => listScheduledMessages({ data: { inboxId: effectiveInboxId!, limit: 50 } }),
  })

  const rows: ListRow[] = useMemo(() => {
    if (debouncedQuery) {
      return (searchQuery.data?.items ?? []).map((hit) => ({
        id: hit.id,
        inboxId: hit.inboxId,
        threadId: hit.threadId,
        fromAddress: hit.fromAddress,
        fromName: hit.fromName,
        subject: hit.subject,
        direction: hit.direction,
        messageAt: hit.messageAt,
        snippet: hit.snippet,
        readAt: hit.messageAt,
      }))
    }
    return messagesQuery.data?.items ?? []
  }, [debouncedQuery, searchQuery.data, messagesQuery.data])

  const detailQuery = useQuery({
    queryKey: ['message', selectedLocator?.inboxId, selectedLocator?.messageId],
    enabled: Boolean(selectedLocator),
    queryFn: () => getMessage({ data: selectedLocator! }),
  })

  const threadQuery = useQuery({
    queryKey: ['thread', selectedLocator?.inboxId, detailQuery.data?.threadId],
    enabled: Boolean(selectedLocator && detailQuery.data?.threadId),
    queryFn: () =>
      getThread({ data: { inboxId: selectedLocator!.inboxId, threadId: detailQuery.data!.threadId! } }),
  })

  const labelsQuery = useQuery({
    queryKey: ['labels', selectedLocator?.inboxId],
    enabled: Boolean(selectedLocator?.inboxId),
    queryFn: () => listInboxLabels({ data: { inboxId: selectedLocator!.inboxId } }),
  })

  const rowVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => listScrollRef.current,
    estimateSize: () => 78,
    overscan: 6,
  })

  function invalidateMail() {
    void queryClient.invalidateQueries({ queryKey: ['messages'] })
    void queryClient.invalidateQueries({ queryKey: ['drafts'] })
    void queryClient.invalidateQueries({ queryKey: ['scheduled'] })
    void queryClient.invalidateQueries({ queryKey: ['message'] })
    void queryClient.invalidateQueries({ queryKey: ['thread'] })
  }

  async function selectRow(row: ListRow) {
    setSelectedLocator({ inboxId: row.inboxId, messageId: row.id })
    if (!row.readAt && !debouncedQuery) {
      try {
        await updateMessageState({ data: { inboxId: row.inboxId, messageId: row.id, read: true } })
        invalidateMail()
      } catch {
        // Viewer role may be read-only.
      }
    }
  }

  const selectedIndex = useMemo(
    () => (selectedLocator ? rows.findIndex((r) => r.id === selectedLocator.messageId) : -1),
    [rows, selectedLocator],
  )

  // TanStack Hotkeys: J / K / C / R / / / E
  useHotkey('J', () => {
    if (rows.length === 0) return
    const next = rows[Math.min(rows.length - 1, selectedIndex + 1)]
    if (next) void selectRow(next)
  }, { enabled: !composeOpen })

  useHotkey('K', () => {
    if (rows.length === 0) return
    const prev = rows[Math.max(0, selectedIndex - 1)]
    if (prev) void selectRow(prev)
  }, { enabled: !composeOpen })

  useHotkey('C', () => {
    setComposeMode({ kind: 'new', defaultInboxId: effectiveInboxId })
    setComposeOpen(true)
  }, { enabled: !composeOpen && inboxes.length > 0 })

  useHotkey('R', () => {
    if (!detailQuery.data) return
    setComposeMode({
      kind: 'reply',
      inboxId: detailQuery.data.inboxId,
      messageId: detailQuery.data.id,
      subject: detailQuery.data.subject,
    })
    setComposeOpen(true)
  }, { enabled: !composeOpen && Boolean(detailQuery.data) })

  useHotkey('/', (e) => {
    e.preventDefault()
    searchInputRef.current?.focus()
  }, { enabled: !composeOpen })

  useHotkey('E', () => {
    if (!detailQuery.data) return
    void toggleState({ archived: !detailQuery.data.archivedAt })
  }, { enabled: !composeOpen && Boolean(detailQuery.data) })

  useEffect(() => {
    if (routeSearch.compose && inboxes.length > 0) {
      setComposeMode({ kind: 'new', defaultInboxId: effectiveInboxId })
      setComposeOpen(true)
    }
  }, [routeSearch.compose, inboxes.length, effectiveInboxId])

  async function toggleState(patch: { read?: boolean; starred?: boolean; archived?: boolean }) {
    if (!selectedLocator) return
    try {
      await updateMessageState({ data: { ...selectedLocator, ...patch } })
      invalidateMail()
      notify(t('common.savedSuccessfully'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    }
  }

  async function handleToggleLabel(labelId: string, assigned: boolean) {
    if (!selectedLocator) return
    try {
      await setMessageLabel({ data: { ...selectedLocator, labelId, assigned } })
      invalidateMail()
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    }
  }

  async function handleCreateLabel() {
    if (!selectedLocator || !newLabelName.trim()) return
    try {
      const created = await createInboxLabel({
        data: { inboxId: selectedLocator.inboxId, name: newLabelName.trim() },
      })
      await setMessageLabel({ data: { ...selectedLocator, labelId: created.id, assigned: true } })
      setNewLabelName('')
      void queryClient.invalidateQueries({ queryKey: ['labels', selectedLocator.inboxId] })
      invalidateMail()
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    }
  }

  async function handleOpenDraft(draftId: string) {
    if (!effectiveInboxId) return
    try {
      const draft = await getDraft({ data: { inboxId: effectiveInboxId, draftId } })
      const byKind = (kind: 'to' | 'cc' | 'bcc') =>
        draft.recipients
          .filter((r) => r.kind === kind)
          .map((r) => r.email)
          .join(', ')
      setComposeMode({
        kind: 'draft',
        inboxId: effectiveInboxId,
        draftId: draft.id,
        revision: draft.revision,
        subject: draft.subject ?? '',
        to: byKind('to'),
        cc: byKind('cc'),
        bcc: byKind('bcc'),
        textBody: draft.textBody ?? '',
        htmlBody: draft.htmlBody ?? '',
      })
      setComposeOpen(true)
    } catch {
      notify(t('common.unexpectedError'), 'error')
    }
  }

  const inboxMap = useMemo(() => new Map(inboxes.map((i) => [i.id, i])), [inboxes])
  const detail = detailQuery.data

  return (
    <div className="flex flex-col h-[calc(100vh-3.5rem)] lg:h-screen" data-route="inbox">
      {/* Top Toolbar */}
      <div className="border-b bg-background px-4 py-3 space-y-2.5 shrink-0">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1 min-w-52">
            <Search className="size-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <Input
              ref={searchInputRef}
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder={t('inbox.searchPlaceholder')}
              className="pl-9 h-9"
            />
          </div>

          <Select value={selectedInboxId} onValueChange={setSelectedInboxId}>
            <SelectTrigger className="w-48 h-9">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t('inbox.allInboxes')}</SelectItem>
              {inboxes.map((inbox) => (
                <SelectItem key={inbox.id} value={inbox.id}>
                  {inbox.email}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Tooltip>
            <TooltipTrigger asChild>
              <label className="inline-flex items-center gap-2 rounded-md border px-2.5 h-9 text-xs cursor-pointer hover:bg-muted/50">
                <Sparkles className="size-3.5 text-muted-foreground" />
                <span className="hidden sm:inline">{t('inbox.enhancedSearch')}</span>
                <Switch checked={enhancedSearch} onCheckedChange={setEnhancedSearch} />
              </label>
            </TooltipTrigger>
            <TooltipContent>{t('inbox.enhancedSearchTooltip')}</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon-sm" className="hidden md:inline-flex" aria-label={t('inbox.shortcutsTitle')}>
                <Keyboard className="size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent className="space-y-1">
              <p className="font-medium">{t('inbox.shortcutsTitle')}</p>
              <p>J / K — {t('inbox.shortcutNext')} / {t('inbox.shortcutPrev')}</p>
              <p>C — {t('inbox.shortcutCompose')}</p>
              <p>R — {t('inbox.shortcutReply')}</p>
              <p>E — {t('inbox.shortcutArchive')}</p>
              <p>/ — {t('inbox.shortcutSearch')}</p>
            </TooltipContent>
          </Tooltip>

          <Button
            size="sm"
            onClick={() => {
              setComposeMode({ kind: 'new', defaultInboxId: effectiveInboxId })
              setComposeOpen(true)
            }}
            disabled={inboxes.length === 0}
          >
            <PenSquare className="size-3.5" />
            <span>{t('inbox.compose')}</span>
          </Button>
        </div>

        {/* View filter pills */}
        <div className="flex items-center gap-1 overflow-x-auto pb-0.5">
          {(['inbox', 'unread', 'starred', 'archived', 'drafts', 'scheduled'] as InboxView[]).map((tab) => (
            <Button
              key={tab}
              variant={view === tab ? 'secondary' : 'ghost'}
              size="sm"
              className="h-7 text-xs px-2.5"
              onClick={() => {
                setView(tab)
                setSearchInput('')
              }}
            >
              {t(`inbox.views.${tab}`)}
            </Button>
          ))}
        </div>

        {debouncedQuery && searchQuery.data?.degradedReason && (
          <Alert variant="warning" className="py-2">
            <AlertDescription>
              {t('inbox.searchDegraded', {
                reason: t(`inbox.degradedReasons.${searchQuery.data.degradedReason}`),
              })}
            </AlertDescription>
          </Alert>
        )}
      </div>

      {/* Main Split Pane */}
      {view === 'drafts' || view === 'scheduled' ? (
        <div className="flex-1 overflow-y-auto p-4 sm:p-6">
          {!effectiveInboxId ? (
            <EmptyState icon={InboxIcon} title={t('inbox.selectInboxFirst')} />
          ) : view === 'drafts' ? (
            (draftsQuery.data?.items.length ?? 0) === 0 ? (
              <EmptyState icon={Mail} title={t('inbox.noDrafts')} />
            ) : (
              <div className="divide-y rounded-lg border bg-card">
                {draftsQuery.data!.items.map((draft) => (
                  <div key={draft.id} className="flex items-center justify-between gap-3 px-4 py-3">
                    <div className="min-w-0">
                      <p className="text-sm font-medium truncate">{draft.subject || t('inbox.noSubject')}</p>
                      <p className="text-xs text-muted-foreground truncate mt-0.5">
                        {draft.recipients.map((r) => r.email).join(', ') || t('common.none')}
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <Button variant="outline" size="sm" onClick={() => handleOpenDraft(draft.id)}>
                        {t('common.edit')}
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        onClick={async () => {
                          await deleteDraft({ data: { inboxId: effectiveInboxId, draftId: draft.id } })
                          invalidateMail()
                        }}
                        aria-label={t('common.delete')}
                      >
                        <Trash2 className="size-3.5 text-destructive" />
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )
          ) : (scheduledQuery.data?.items.length ?? 0) === 0 ? (
            <EmptyState icon={Clock} title={t('inbox.noScheduled')} />
          ) : (
            <div className="divide-y rounded-lg border bg-card">
              {scheduledQuery.data!.items.map((item) => {
                const when = new Date(item.scheduledAt)
                return (
                  <div key={item.id} className="flex items-center justify-between gap-3 px-4 py-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <Badge variant={item.status === 'scheduled' ? 'secondary' : 'outline'}>
                          {t(`inbox.status.${item.status as 'scheduled' | 'cancelled' | 'sent' | 'failed'}`)}
                        </Badge>
                        <span className="text-xs text-muted-foreground tabular-nums">
                          {formatDate(when, locale, timezone)} {formatTime(when, locale, timezone)}
                        </span>
                      </div>
                    </div>
                    {item.status === 'scheduled' && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={async () => {
                          await cancelScheduledMessage({ data: { inboxId: effectiveInboxId, scheduleId: item.id } })
                          invalidateMail()
                          notify(t('common.savedSuccessfully'), 'success')
                        }}
                      >
                        {t('inbox.cancelSchedule')}
                      </Button>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      ) : (
        <div className="flex-1 grid lg:grid-cols-12 min-h-0">
          {/* Virtualized Message List */}
          <div
            ref={listScrollRef}
            className={`lg:col-span-5 xl:col-span-4 border-r overflow-y-auto ${selectedLocator ? 'hidden lg:block' : 'block'}`}
          >
            {messagesQuery.isLoading || searchQuery.isLoading ? (
              <div className="p-3 space-y-2.5">
                <Skeleton className="h-16 w-full" />
                <Skeleton className="h-16 w-full" />
                <Skeleton className="h-16 w-full" />
                <Skeleton className="h-16 w-full" />
              </div>
            ) : rows.length === 0 ? (
              <div className="p-4">
                <EmptyState icon={InboxIcon} title={t('inbox.noMessages')} description={t('inbox.noMessagesHint')} />
              </div>
            ) : (
              <div style={{ height: `${rowVirtualizer.getTotalSize()}px`, position: 'relative', width: '100%' }}>
                {rowVirtualizer.getVirtualItems().map((vRow) => {
                  const row = rows[vRow.index]!
                  const active = selectedLocator?.messageId === row.id
                  const when = new Date(row.messageAt)
                  const inboxMeta = inboxMap.get(row.inboxId)
                  return (
                    <button
                      key={row.id}
                      type="button"
                      onClick={() => void selectRow(row)}
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        transform: `translateY(${vRow.start}px)`,
                      }}
                      className={`w-full text-left px-3.5 py-2.5 border-b transition-colors cursor-pointer ${
                        active ? 'bg-accent' : 'hover:bg-muted/40'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className={`text-xs truncate ${!row.readAt ? 'font-semibold text-foreground' : 'text-foreground/90'}`}>
                          {row.fromName || row.fromAddress}
                        </span>
                        <span className="text-[11px] text-muted-foreground tabular-nums shrink-0">
                          {formatDate(when, locale, timezone, { month: 'short', day: 'numeric' })}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 mt-0.5">
                        {!row.readAt && <span className="size-1.5 rounded-full bg-primary shrink-0" />}
                        <span className={`text-xs truncate flex-1 ${!row.readAt ? 'font-semibold' : 'font-normal'}`}>
                          {row.subject || t('inbox.noSubject')}
                        </span>
                        {row.starred && <Star className="size-3 fill-amber-400 text-amber-400 shrink-0" />}
                      </div>
                      <div className="flex items-center justify-between gap-2 mt-1">
                        <span className="text-[11px] text-muted-foreground truncate">
                          {row.snippet ?? inboxMeta?.email ?? ''}
                        </span>
                        {row.status && (
                          <Badge variant="outline" className="text-[10px] px-1.5 py-0">
                            {t(`inbox.status.${row.status as 'received' | 'queued' | 'sent' | 'accepted' | 'delivered' | 'bounced' | 'failed' | 'cancelled'}`)}
                          </Badge>
                        )}
                      </div>
                    </button>
                  )
                })}
              </div>
            )}
          </div>

          {/* Detail & Thread Reader */}
          <div className={`lg:col-span-7 xl:col-span-8 flex flex-col min-h-0 ${selectedLocator ? 'flex' : 'hidden lg:flex'}`}>
            {!selectedLocator ? (
              <div className="flex-1 flex items-center justify-center p-6">
                <EmptyState
                  icon={MailOpen}
                  title={t('inbox.selectMessage')}
                  description={t('inbox.selectMessageHint')}
                />
              </div>
            ) : detailQuery.isLoading || !detail ? (
              <div className="p-6 space-y-4">
                <Skeleton className="h-7 w-2/3" />
                <Skeleton className="h-4 w-1/2" />
                <Skeleton className="h-48 w-full" />
              </div>
            ) : (
              <>
                {/* Detail Toolbar */}
                <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 border-b bg-card/40 shrink-0">
                  <div className="flex items-center gap-1">
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="lg:hidden"
                      onClick={() => setSelectedLocator(null)}
                      aria-label={t('common.back')}
                    >
                      <ArrowLeft className="size-4" />
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setComposeMode({
                          kind: 'reply',
                          inboxId: detail.inboxId,
                          messageId: detail.id,
                          subject: detail.subject,
                        })
                        setComposeOpen(true)
                      }}
                    >
                      <Reply className="size-3.5" />
                      <span>{t('inbox.reply')}</span>
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setComposeMode({
                          kind: 'reply',
                          inboxId: detail.inboxId,
                          messageId: detail.id,
                          replyAll: true,
                          subject: detail.subject,
                        })
                        setComposeOpen(true)
                      }}
                    >
                      <ReplyAll className="size-3.5" />
                      <span className="hidden sm:inline">{t('inbox.replyAll')}</span>
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setComposeMode({
                          kind: 'forward',
                          inboxId: detail.inboxId,
                          messageId: detail.id,
                          subject: detail.subject,
                        })
                        setComposeOpen(true)
                      }}
                    >
                      <Forward className="size-3.5" />
                      <span className="hidden sm:inline">{t('inbox.forward')}</span>
                    </Button>
                  </div>

                  <div className="flex items-center gap-1">
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => toggleState({ read: !detail.readAt })}
                      title={detail.readAt ? t('inbox.markUnread') : t('inbox.markRead')}
                    >
                      {detail.readAt ? <Mail className="size-4" /> : <MailOpen className="size-4" />}
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => toggleState({ starred: !detail.starred })}
                      title={detail.starred ? t('inbox.unstar') : t('inbox.star')}
                    >
                      <Star className={`size-4 ${detail.starred ? 'fill-amber-400 text-amber-400' : ''}`} />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => toggleState({ archived: !detail.archivedAt })}
                      title={detail.archivedAt ? t('inbox.unarchive') : t('inbox.archive')}
                    >
                      <Archive className="size-4" />
                    </Button>
                  </div>
                </div>

                {/* Message Body + Thread */}
                <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-5">
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-lg font-semibold tracking-tight">
                        {detail.subject || t('inbox.noSubject')}
                      </h2>
                      <Badge variant="outline">
                        {t(`inbox.status.${detail.status as 'received' | 'queued' | 'sent' | 'accepted' | 'delivered' | 'bounced' | 'failed' | 'cancelled'}`)}
                      </Badge>
                    </div>

                    <div className="text-xs text-muted-foreground space-y-0.5">
                      <div>
                        <span className="font-medium text-foreground">{t('inbox.from')}: </span>
                        <span>{detail.fromName ? `${detail.fromName} <${detail.fromAddress}>` : detail.fromAddress}</span>
                      </div>
                      {detail.recipients.length > 0 && (
                        <div>
                          <span className="font-medium text-foreground">{t('inbox.to')}: </span>
                          <span>
                            {detail.recipients
                              .filter((r) => r.kind === 'to')
                              .map((r) => r.email)
                              .join(', ')}
                          </span>
                        </div>
                      )}
                      <div className="tabular-nums">
                        {formatDate(new Date(detail.messageAt), locale, timezone)}{' '}
                        {formatTime(new Date(detail.messageAt), locale, timezone)}
                      </div>
                    </div>

                    {/* Labels */}
                    <div className="flex flex-wrap items-center gap-1.5 pt-1">
                      {(labelsQuery.data ?? []).map((lbl) => {
                        const assigned = detail.labels.some((l) => l.id === lbl.id)
                        return (
                          <button
                            key={lbl.id}
                            type="button"
                            onClick={() => void handleToggleLabel(lbl.id, !assigned)}
                            className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] transition-colors cursor-pointer ${
                              assigned
                                ? 'bg-primary text-primary-foreground border-primary'
                                : 'bg-background text-muted-foreground hover:bg-muted'
                            }`}
                          >
                            <Tag className="size-2.5" />
                            <span>{lbl.name}</span>
                          </button>
                        )
                      })}
                      <div className="inline-flex items-center gap-1">
                        <Input
                          value={newLabelName}
                          onChange={(e) => setNewLabelName(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault()
                              void handleCreateLabel()
                            }
                          }}
                          placeholder={t('inbox.newLabelPlaceholder')}
                          className="h-6 w-28 text-[11px] px-2"
                        />
                        <Button variant="ghost" size="icon-sm" className="size-6" onClick={handleCreateLabel}>
                          <Plus className="size-3" />
                        </Button>
                      </div>
                    </div>
                  </div>

                  <Separator />

                  {/* Sanitized HTML or Plain Text */}
                  {detail.sanitizedHtml ? (
                    <div
                      className="mail-prose"
                      dangerouslySetInnerHTML={{ __html: detail.sanitizedHtml }}
                    />
                  ) : (
                    <pre className="whitespace-pre-wrap font-sans text-sm leading-relaxed text-foreground">
                      {detail.textBody || ''}
                    </pre>
                  )}

                  {/* Attachments */}
                  {detail.attachments.length > 0 && (
                    <div className="space-y-2 pt-2">
                      <p className="text-xs font-medium text-muted-foreground inline-flex items-center gap-1.5">
                        <Paperclip className="size-3.5" />
                        <span>{t('inbox.attachments')}</span>
                      </p>
                      <div className="flex flex-wrap gap-2">
                        {detail.attachments.map((att) => (
                          <a
                            key={att.id}
                            href={`/api/attachments/${encodeURIComponent(att.id)}?inboxId=${encodeURIComponent(detail.inboxId)}`}
                            className="inline-flex items-center gap-2 rounded-md border bg-card px-3 py-1.5 text-xs hover:bg-muted/50 transition-colors"
                          >
                            <Download className="size-3.5 text-muted-foreground" />
                            <span className="font-medium max-w-48 truncate">{att.filename ?? att.id}</span>
                            <span className="text-muted-foreground tabular-nums">
                              {formatNumber(Math.max(1, Math.round(att.sizeBytes / 1024)), locale)} KB
                            </span>
                          </a>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Thread messages selector */}
                  {(threadQuery.data?.messages.length ?? 0) > 1 && (
                    <div className="pt-4 space-y-2">
                      <Separator />
                      <p className="text-xs font-medium text-muted-foreground pt-2">
                        {t('common.countItems', { count: threadQuery.data!.messages.length })}
                      </p>
                      <div className="divide-y rounded-md border">
                        {threadQuery.data!.messages.map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            onClick={() => setSelectedLocator({ inboxId: item.inboxId, messageId: item.id })}
                            className={`w-full flex items-center justify-between gap-2 px-3 py-2 text-left text-xs cursor-pointer ${
                              item.id === detail.id ? 'bg-accent font-medium' : 'hover:bg-muted/40'
                            }`}
                          >
                            <span className="truncate">{item.fromName || item.fromAddress}</span>
                            <span className="text-muted-foreground tabular-nums shrink-0">
                              {formatDate(new Date(item.messageAt), locale, timezone, { month: 'short', day: 'numeric' })}{' '}
                              {formatTime(new Date(item.messageAt), locale, timezone)}
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      )}

      <ComposeDialog
        open={composeOpen}
        onOpenChange={setComposeOpen}
        mode={composeMode}
        inboxes={inboxes}
        onSuccess={invalidateMail}
      />
    </div>
  )
}
