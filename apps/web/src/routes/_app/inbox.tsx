import type { InboxFilterCriteria } from '@openagentinbox/core'
import { formatDate, formatNumber, formatTime } from '@openagentinbox/i18n'
import { useHotkey } from '@tanstack/react-hotkeys'
import { useDebouncedValue } from '@tanstack/react-pacer'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { useVirtualizer } from '@tanstack/react-virtual'
import {
  Archive,
  ArrowLeft,
  Clock,
  Copy,
  Download,
  FileCode2,
  FileEdit,
  Files,
  Forward,
  ImageOff,
  Inbox as InboxIcon,
  Keyboard,
  Layers,
  Mail,
  MailOpen,
  Paperclip,
  PenSquare,
  Plus,
  Reply,
  ReplyAll,
  Search,
  Send,
  SlidersHorizontal,
  Star,
  Tag,
  Trash2,
  WrapText,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { z } from 'zod'
import { TintedIcon } from '@/components/brand-icons'
import { ComposeDialog, type ComposeMode } from '@/components/compose-dialog'
import { EmailAvatar } from '@/components/email-avatar'
import { InboxFilters } from '@/components/inbox-filters'
import { EmptyState } from '@/components/page-header'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Separator } from '@/components/ui/separator'
import { Skeleton } from '@/components/ui/skeleton'
import { useToast } from '@/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { usePreferences } from '@/lib/preferences'
import { messageStatusVariant } from '@/lib/status'
import { cn } from '@/lib/utils'
import { useWorkspace } from '@/lib/workspace'
import {
  cancelScheduledMessage,
  deleteDraft,
  getDraft,
} from '@/server/drafts.functions'
import { InboxEmptyState } from '@/components/inbox-empty-state'
import { InboxPending } from '@/components/page-pending'
import { draftsOptions, labelsOptions, messageOptions, messagesOptions, scheduledOptions, windowedPages } from '@/lib/queries/inbox'
import { inboxesOptions, verifiedDomainsOptions } from '@/lib/queries/mail'
import { canManage, currentWorkspace, sessionQueryOptions } from '@/lib/queries/session'
import {
  createInboxLabel,
  getMessage,
  getMessageRawSource,
  getThread,
  setMessageLabel,
  updateMessageState,
} from '@/server/messages.functions'
import { searchInboxMessages } from '@/server/search.functions'

const SPLIT_STORAGE_KEY = 'oai_inbox_split_pct'
const DEFAULT_SPLIT_PCT = 36
const MIN_SPLIT_PCT = 24
const MAX_SPLIT_PCT = 62

const inboxViewSchema = z.enum(['all', 'inbox', 'sent', 'unread', 'starred', 'archived', 'drafts', 'scheduled'])
const inboxSearchSchema = z.object({
  inboxId: z.string().optional(),
  messageId: z.string().optional(),
  compose: z.boolean().optional(),
  view: inboxViewSchema.optional(),
})

export const Route = createFileRoute('/_app/inbox')({
  validateSearch: inboxSearchSchema,
  loaderDeps: ({ search: { view, inboxId, messageId } }) => ({ view, inboxId, messageId }),
  loader: async ({ context: { queryClient }, deps: { inboxId, messageId, view = 'inbox' } }) => {
    const org = await currentWorkspace(queryClient)
    if (!org) return
    if (inboxId && messageId) {
      const remote = queryClient.getQueryData(sessionQueryOptions.queryKey)?.preferences.loadRemoteImages
      void queryClient.prefetchQuery(messageOptions(inboxId, messageId, remote))
      void queryClient.prefetchQuery(labelsOptions(inboxId))
    }
    const list = inboxesOptions(org.id)
    // The domain choice is primary only for an empty workspace. Start it in
    // parallel on a cold visit, then let populated inboxes render without it.
    const domainRequest = canManage(org) && !queryClient.getQueryData(list.queryKey)?.length
      ? queryClient.prefetchQuery(verifiedDomainsOptions(org.id))
      : undefined
    const [inboxes] = await Promise.all([
      queryClient.ensureQueryData(list),
      view === 'drafts' ? queryClient.ensureInfiniteQueryData(draftsOptions(org.id, inboxId))
        : view === 'scheduled' ? queryClient.ensureInfiniteQueryData(scheduledOptions(org.id, inboxId))
        : queryClient.ensureInfiniteQueryData(messagesOptions({ organizationId: org.id, inboxId, folder: view })),
    ])
    if (!inboxes.length) await domainRequest
  },
  pendingComponent: InboxPending,
  component: UnifiedInboxPage,
})

type InboxView = z.infer<typeof inboxViewSchema>
type MessageStatus = Awaited<ReturnType<typeof getMessage>>['status']

const VIEW_TABS: { key: InboxView; icon: typeof InboxIcon }[] = [
  { key: 'all', icon: Files },
  { key: 'inbox', icon: InboxIcon },
  { key: 'sent', icon: Send },
  { key: 'unread', icon: Mail },
  { key: 'starred', icon: Star },
  { key: 'archived', icon: Archive },
  { key: 'drafts', icon: FileEdit },
  { key: 'scheduled', icon: Clock },
]

type ListRow = {
  id: string
  inboxId: string
  threadId: string | null
  fromAddress: string
  fromName: string | null
  recipientAddress?: string | null
  recipientName?: string | null
  subject: string
  direction: 'inbound' | 'outbound'
  status: MessageStatus
  readAt?: Date | string | null
  archivedAt?: Date | string | null
  starred?: boolean
  messageAt: Date | string
  snippet?: string
}

function messageStatusKey(status: MessageStatus) {
  if (status === 'sending') return 'inbox.sending'
  if (status === 'unknown') return 'common.unknown'
  return `inbox.status.${status}` as const
}

function LoadMore({ query }: { query: {
  hasNextPage: boolean
  isFetching: boolean
  isFetchingNextPage: boolean
  isFetchNextPageError: boolean
  fetchNextPage: () => Promise<unknown>
} }) {
  const { t } = useTranslation()
  if (!query.hasNextPage) return null
  return (
    <div className="flex justify-center px-4 py-3">
      <Button variant="outline" size="sm" disabled={query.isFetching} onClick={() => void query.fetchNextPage()}>
        {query.isFetchingNextPage ? t('common.loading') : query.isFetchNextPageError ? t('common.retry') : t('inbox.loadMore')}
      </Button>
    </div>
  )
}

function LoadPrevious({ query }: { query: {
  hasPreviousPage: boolean
  isFetching: boolean
  isFetchingPreviousPage: boolean
  isFetchPreviousPageError: boolean
  fetchPreviousPage: () => Promise<unknown>
} }) {
  const { t } = useTranslation()
  if (!query.hasPreviousPage) return null
  return (
    <div className="flex justify-center px-4 py-3">
      <Button variant="outline" size="sm" disabled={query.isFetching} onClick={() => void query.fetchPreviousPage()}>
        {query.isFetchingPreviousPage ? t('common.loading') : query.isFetchPreviousPageError ? t('common.retry') : t('common.back')}
      </Button>
    </div>
  )
}

function UnifiedInboxPage() {
  const { t } = useTranslation()
  const { organizationId, activeOrganization } = useWorkspace()
  const inboxes = useQuery(inboxesOptions(organizationId))
  if (!organizationId || (inboxes.isSuccess && inboxes.data.length === 0)) {
    return (
      <div className="workspace-page" data-route="inbox">
        <h1 className="text-xl font-bold sm:text-2xl">{t('inbox.title')}</h1>
        <InboxEmptyState />
      </div>
    )
  }
  return <InboxPage key={organizationId} organizationId={organizationId} viewer={activeOrganization?.role === 'viewer'} />
}

function InboxPage({ organizationId, viewer }: { organizationId: string; viewer: boolean }) {
  const { t } = useTranslation()
  const { notify } = useToast()
  const { locale, timezone, loadRemoteImages } = usePreferences()
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const routeSearch = Route.useSearch()
  const view = routeSearch.view ?? 'inbox'

  const [filtersOpen, setFiltersOpen] = useState(false)
  const [criteria, setCriteria] = useState<InboxFilterCriteria>()
  const [searchInput, setSearchInput] = useState('')
  const [debouncedQuery] = useDebouncedValue(searchInput.trim(), { wait: 300 })
  const [selection, setSelectedLocator] = useState<{ inboxId: string; messageId: string } | null>(
    routeSearch.inboxId && routeSearch.messageId
      ? { inboxId: routeSearch.inboxId, messageId: routeSearch.messageId }
      : null,
  )
  const [composeOpen, setComposeOpen] = useState(false)
  const [composeMode, setComposeMode] = useState<ComposeMode>({ kind: 'new' })
  const [newLabelName, setNewLabelName] = useState('')
  const [labelMenuOpen, setLabelMenuOpen] = useState(false)
  const [highlightedLabelIdx, setHighlightedLabelIdx] = useState(0)
  const [allowedRemoteIds, setAllowedRemoteIds] = useState<string[]>([])
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [detailsTab, setDetailsTab] = useState<'headers' | 'raw'>('headers')
  const [wrapRawLines, setWrapRawLines] = useState(true)

  // Draggable split ratio between message list and reading pane (desktop)
  const [listPct, setListPct] = useState<number>(DEFAULT_SPLIT_PCT)
  const [draggingSplit, setDraggingSplit] = useState(false)
  const splitContainerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (typeof window === 'undefined') return
    const saved = Number(window.localStorage.getItem(SPLIT_STORAGE_KEY))
    if (Number.isFinite(saved) && saved >= MIN_SPLIT_PCT && saved <= MAX_SPLIT_PCT) {
      setListPct(saved)
    }
  }, [])

  const updateSplitPct = useCallback((next: number) => {
    const clamped = Math.min(MAX_SPLIT_PCT, Math.max(MIN_SPLIT_PCT, Math.round(next * 10) / 10))
    setListPct(clamped)
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(SPLIT_STORAGE_KEY, String(clamped))
    }
  }, [])

  const handleSplitPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      event.preventDefault()
      setDraggingSplit(true)

      const onMove = (moveEvent: PointerEvent) => {
        const container = splitContainerRef.current
        if (!container) return
        const rect = container.getBoundingClientRect()
        if (rect.width <= 0) return
        const ratio = ((moveEvent.clientX - rect.left) / rect.width) * 100
        updateSplitPct(ratio)
      }

      const onUp = () => {
        setDraggingSplit(false)
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onUp)
      }

      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onUp)
    },
    [updateSplitPct],
  )

  useEffect(() => {
    setSelectedLocator(routeSearch.inboxId && routeSearch.messageId ? { inboxId: routeSearch.inboxId, messageId: routeSearch.messageId } : null)
    setFiltersOpen(false)
  }, [routeSearch.inboxId, routeSearch.messageId, view])

  function handleInboxChange(nextId: string) {
    setSelectedLocator(null)
    void navigate({
      to: '/inbox',
      search: (prev) => ({
        ...prev,
        inboxId: nextId === 'all' ? undefined : nextId,
        messageId: undefined,
      }),
      replace: true,
    })
  }

  function handleViewChange(next: InboxView) {
    if (next === view) return
    setSelectedLocator(null)
    void navigate({
      to: '/inbox',
      search: (prev) => ({ ...prev, view: next === 'inbox' ? undefined : next, messageId: undefined, compose: undefined }),
    })
  }

  function applyFilter(criteria: InboxFilterCriteria) {
    setSelectedLocator(null)
    setCriteria(Object.values(criteria).some((value) => value !== undefined) ? criteria : undefined)
  }

  const searchInputRef = useRef<HTMLInputElement>(null)
  const listScrollRef = useRef<HTMLDivElement>(null)

  const inboxesQuery = useQuery(inboxesOptions(organizationId))
  const inboxes = inboxesQuery.data ?? []
  const canCompose = !viewer && inboxes.some(i => i.active)
  const inboxMap = useMemo(() => new Map(inboxes.map((i) => [i.id, i])), [inboxes])
  const effectiveInboxId = routeSearch.inboxId && (!inboxesQuery.isSuccess || inboxMap.has(routeSearch.inboxId)) ? routeSearch.inboxId : undefined
  const selectedInboxId = effectiveInboxId ?? 'all'
  const selectedLocator = selection && inboxMap.has(selection.inboxId) ? selection : null

  const isDraftView = view === 'drafts' || view === 'scheduled'
  const folder = isDraftView ? 'inbox' : view
  const isSearching = !isDraftView && Boolean(debouncedQuery)
  const browse = { organizationId: organizationId ?? undefined, inboxId: effectiveInboxId, folder, criteria }

  const messagesQuery = useInfiniteQuery({
    ...messagesOptions(browse),
    enabled: !isDraftView && !isSearching,
  })

  const searchQuery = useInfiniteQuery({
    ...windowedPages,
    queryKey: ['search', browse, debouncedQuery],
    enabled: isSearching,
    queryFn: ({ pageParam }) =>
      searchInboxMessages({
        data: {
          ...browse,
          query: debouncedQuery,
          limit: 50,
          cursor: pageParam.cursor,
        },
      }),
  })
  const firstSearchPage = searchQuery.data?.pages[0]
  const searchFallbackReason = firstSearchPage?.mode === 'lexical' ? firstSearchPage.degradedReason : null
  const messageListQuery = isSearching ? searchQuery : messagesQuery

  const draftsQuery = useInfiniteQuery({
    ...draftsOptions(organizationId, effectiveInboxId),
    enabled: view === 'drafts',
  })
  const scheduledQuery = useInfiniteQuery({
    ...scheduledOptions(organizationId, effectiveInboxId),
    enabled: view === 'scheduled',
  })
  const draftViewQuery = view === 'drafts' ? draftsQuery : scheduledQuery
  const draftItems = draftsQuery.data?.pages.flatMap((page) => page.items) ?? []
  const scheduledItems = scheduledQuery.data?.pages.flatMap((page) => page.items) ?? []

  const rows: ListRow[] = useMemo(() => isSearching
    ? searchQuery.data?.pages.flatMap((page) => page.items) ?? []
    : messagesQuery.data?.pages.flatMap((page) => page.items) ?? [], [isSearching, searchQuery.data, messagesQuery.data])

  useEffect(() => {
    listScrollRef.current?.scrollTo({ top: 0 })
  }, [view, organizationId, effectiveInboxId, criteria, debouncedQuery])

  const allowRemoteForSelected = Boolean(
    selectedLocator && (loadRemoteImages || allowedRemoteIds.includes(selectedLocator.messageId)),
  )

  const detailQuery = useQuery(messageOptions(selectedLocator?.inboxId, selectedLocator?.messageId, allowRemoteForSelected))

  const rawSourceQuery = useQuery({
    queryKey: ['message-raw', selectedLocator?.inboxId, selectedLocator?.messageId],
    enabled: detailsOpen && detailsTab === 'raw' && Boolean(selectedLocator),
    queryFn: () => getMessageRawSource({ data: selectedLocator! }),
  })

  const threadQuery = useQuery({
    queryKey: ['thread', selectedLocator?.inboxId, detailQuery.data?.threadId],
    enabled: Boolean(selectedLocator && detailQuery.data?.threadId),
    queryFn: () =>
      getThread({ data: { inboxId: selectedLocator!.inboxId, threadId: detailQuery.data!.threadId! } }),
  })

  const labelsQuery = useQuery(labelsOptions(selectedLocator?.inboxId))

  const rowVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => listScrollRef.current,
    estimateSize: () => 86,
    overscan: 6,
  })

  function invalidateMail() {
    void queryClient.invalidateQueries({ queryKey: ['messages'] })
    void queryClient.invalidateQueries({ queryKey: ['search'] })
    void queryClient.invalidateQueries({ queryKey: ['drafts'] })
    void queryClient.invalidateQueries({ queryKey: ['scheduled'] })
    void queryClient.invalidateQueries({ queryKey: ['message'] })
    void queryClient.invalidateQueries({ queryKey: ['thread'] })
  }

  async function selectRow(row: ListRow) {
    setSelectedLocator({ inboxId: row.inboxId, messageId: row.id })
    setNewLabelName('')
    setLabelMenuOpen(false)
    setDetailsOpen(false)
    if (!row.readAt && row.direction === 'inbound') {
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

  const shortcutsEnabled = !composeOpen && !filtersOpen && !detailsOpen

  useHotkey('J', () => {
    if (rows.length === 0) return
    const index = Math.min(rows.length - 1, selectedIndex + 1)
    const next = rows[index]
    rowVirtualizer.scrollToIndex(index, { align: 'auto' })
    if (next) void selectRow(next)
  }, { enabled: shortcutsEnabled })

  useHotkey('K', () => {
    if (rows.length === 0) return
    const index = Math.max(0, selectedIndex - 1)
    const prev = rows[index]
    rowVirtualizer.scrollToIndex(index, { align: 'auto' })
    if (prev) void selectRow(prev)
  }, { enabled: shortcutsEnabled })

  useHotkey('C', () => {
    setComposeMode({ kind: 'new', defaultInboxId: effectiveInboxId })
    setComposeOpen(true)
  }, { enabled: shortcutsEnabled && canCompose })

  useHotkey('R', () => {
    if (!detailQuery.data) return
    setComposeMode({
      kind: 'reply',
      inboxId: detailQuery.data.inboxId,
      messageId: detailQuery.data.id,
      subject: detailQuery.data.subject,
    })
    setComposeOpen(true)
  }, { enabled: shortcutsEnabled && canCompose && Boolean(detailQuery.data) })

  useHotkey('/', (e) => {
    e.preventDefault()
    searchInputRef.current?.focus()
  }, { enabled: shortcutsEnabled && !isDraftView })

  useHotkey('E', () => {
    if (!detailQuery.data) return
    void toggleState({ archived: !detailQuery.data.archivedAt })
  }, { enabled: shortcutsEnabled && Boolean(detailQuery.data) })

  useEffect(() => {
    if (routeSearch.compose && canCompose) {
      setComposeMode({ kind: 'new', defaultInboxId: effectiveInboxId })
      setComposeOpen(true)
    }
  }, [routeSearch.compose, canCompose, effectiveInboxId])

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

  async function handleCreateLabel(explicitName?: string) {
    const trimmed = (explicitName ?? newLabelName).trim()
    if (!selectedLocator || !trimmed) return
    const existing = (labelsQuery.data ?? []).find((lbl) => lbl.name.toLowerCase() === trimmed.toLowerCase())
    try {
      if (existing) {
        await setMessageLabel({ data: { ...selectedLocator, labelId: existing.id, assigned: true } })
      } else {
        const created = await createInboxLabel({
          data: { inboxId: selectedLocator.inboxId, name: trimmed },
        })
        await setMessageLabel({ data: { ...selectedLocator, labelId: created.id, assigned: true } })
        void queryClient.invalidateQueries({ queryKey: ['labels', selectedLocator.inboxId] })
      }
      setNewLabelName('')
      setLabelMenuOpen(false)
      setHighlightedLabelIdx(0)
      invalidateMail()
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    }
  }

  async function copyText(value: string) {
    try {
      await navigator.clipboard.writeText(value)
      notify(t('common.copied'), 'success')
    } catch {
      notify(t('common.unexpectedError'), 'error')
    }
  }

  async function handleOpenDraft(inboxId: string, draftId: string) {
    try {
      const draft = await getDraft({ data: { inboxId, draftId } })
      const byKind = (kind: 'to' | 'cc' | 'bcc') =>
        draft.recipients
          .filter((r) => r.kind === kind)
          .map((r) => r.email)
          .join(', ')
      setComposeMode({
        kind: 'draft',
        inboxId,
        draftId: draft.id,
        revision: draft.revision,
        subject: draft.subject ?? '',
        to: byKind('to'),
        cc: byKind('cc'),
        bcc: byKind('bcc'),
        textBody: draft.textBody ?? '',
        htmlBody: draft.htmlBody ?? '',
        attachments: draft.attachments,
      })
      setComposeOpen(true)
    } catch {
      notify(t('common.unexpectedError'), 'error')
    }
  }

  const detail = detailQuery.data

  const labelSuggestions = useMemo(() => {
    const all = labelsQuery.data ?? []
    const assignedIds = new Set((detail?.labels ?? []).map((l) => l.id))
    const query = newLabelName.trim().toLowerCase()
    const matches = all.filter((lbl) => !assignedIds.has(lbl.id) && (!query || lbl.name.toLowerCase().includes(query)))
    const hasExact = query.length > 0 && all.some((lbl) => lbl.name.toLowerCase() === query)
    return {
      items: matches.slice(0, 25),
      canCreate: query.length > 0 && !hasExact,
      trimmed: newLabelName.trim(),
    }
  }, [labelsQuery.data, detail?.labels, newLabelName])

  const detailHeaderEntries = useMemo(() => {
    const rawHeaders = detail?.headers
    if (!Array.isArray(rawHeaders)) return [] as { name: string; value: string }[]
    return rawHeaders.map((entry) => ({
      name: String(entry.name),
      value: String(entry.value),
    }))
  }, [detail?.headers])

  return (
    <div
      className={cn(
        'flex flex-col h-[calc(100vh-3.5rem)] bg-background p-2.5 sm:p-3.5 gap-3 animate-page-in',
        draggingSplit && 'select-none cursor-col-resize',
      )}
      data-route="inbox"
    >
      <h1 className="sr-only">{t('inbox.title')}</h1>
      {/* Unified Top Toolbar Card */}
      <div className="rounded-2xl border border-border/80 bg-card card-elevated px-3.5 py-2.5 space-y-2 shrink-0">
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="ghost" size="sm" className="h-9 px-2.5 gap-1.5 text-muted-foreground hover:text-foreground" asChild>
            <Link to="/inboxes">
              <ArrowLeft className="size-3.5" />
              <span className="hidden sm:inline">{t('inboxes.backToInboxes')}</span>
            </Link>
          </Button>

          <Select value={selectedInboxId} onValueChange={handleInboxChange}>
            <SelectTrigger aria-label={t('nav.inboxes')} className="w-60 max-w-full h-9 font-medium [&_[data-slot=select-value]]:truncate">
              <div className="flex items-center gap-2 min-w-0 overflow-hidden">
                {selectedInboxId === 'all' ? (
                  <Layers className="size-3.5 text-primary shrink-0" />
                ) : (
                  <EmailAvatar email={inboxMap.get(selectedInboxId)?.email} text={inboxMap.get(selectedInboxId)?.displayName || inboxMap.get(selectedInboxId)?.email || 'M'} size="xs" />
                )}
                <span className="truncate whitespace-nowrap">
                  <SelectValue />
                </span>
              </div>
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

          {!viewer && selectedInboxId !== 'all' && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="icon-sm" className="h-9 w-9" asChild aria-label={t('inboxes.manageSettings')}>
                  <Link to="/inboxes" search={{ manage: selectedInboxId }}>
                    <SlidersHorizontal className="size-4" />
                  </Link>
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t('inboxes.manageSettings')}</TooltipContent>
            </Tooltip>
          )}

          {!isDraftView && (
            <div className="order-last flex min-w-0 flex-1 basis-full items-center gap-2 sm:order-none sm:basis-56">
              <div className="relative min-w-0 flex-1">
                <Search aria-hidden="true" className="size-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <Input
                  ref={searchInputRef}
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  type="search"
                  maxLength={300}
                  aria-label={t('inbox.searchPlaceholder')}
                  placeholder={t('inbox.searchPlaceholder')}
                  className="pl-9 h-9"
                />
              </div>
              <InboxFilters
                organizationId={organizationId}
                criteria={criteria ?? {}}
                onApply={applyFilter}
                open={filtersOpen}
                onOpenChange={setFiltersOpen}
              />
            </div>
          )}

          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon-sm" className="hidden md:inline-flex" aria-label={t('inbox.shortcutsTitle')}>
                <Keyboard className="size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent className="space-y-1">
              <p className="font-semibold">{t('inbox.shortcutsTitle')}</p>
              <p>J / K — {t('inbox.shortcutNext')} / {t('inbox.shortcutPrev')}</p>
              <p>C — {t('inbox.shortcutCompose')}</p>
              <p>R — {t('inbox.shortcutReply')}</p>
              <p>E — {t('inbox.shortcutArchive')}</p>
              <p>/ — {t('inbox.shortcutSearch')}</p>
            </TooltipContent>
          </Tooltip>

          <Button
            size="sm"
            className="h-9 rounded-xl"
            onClick={() => {
              setComposeMode({ kind: 'new', defaultInboxId: effectiveInboxId })
              setComposeOpen(true)
            }}
            disabled={!canCompose}
          >
            <PenSquare className="size-3.5" />
            <span>{t('inbox.compose')}</span>
          </Button>
        </div>

        {/* Folder View Pills */}
        <div role="group" aria-label={t('inbox.filters.folders')} className="flex flex-wrap items-center gap-1">
          {VIEW_TABS.map(({ key: tab, icon: TabIcon }) => {
            const active = view === tab
            return (
              <button
                key={tab}
                type="button"
                aria-pressed={active}
                onClick={() => handleViewChange(tab)}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium whitespace-nowrap transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                  active
                    ? 'bg-accent text-accent-foreground font-semibold'
                    : 'text-muted-foreground hover:bg-muted/80 hover:text-foreground',
                )}
              >
                <TabIcon className="size-3.5" />
                <span>{t(`inbox.views.${tab}`)}</span>
              </button>
            )
          })}
        </div>

        {isSearching && searchFallbackReason && searchFallbackReason !== 'embedding_not_configured' && (
          <Alert variant="warning" className="py-2">
            <AlertDescription>
              {t('inbox.searchDegraded', {
                reason: t(`inbox.degradedReasons.${searchFallbackReason}`),
              })}
            </AlertDescription>
          </Alert>
        )}
      </div>

      {/* Main Content Area: Single Elevated Panel (Drafts/Scheduled) or Balanced Draggable Split Panes */}
      {isDraftView ? (
        <div className="flex-1 min-h-0 overflow-y-auto rounded-2xl border border-border/80 bg-card card-elevated p-4 sm:p-6">
          {draftViewQuery.isLoading ? (
            <Skeleton className="h-18 w-full max-w-3xl rounded-xl" />
          ) : draftViewQuery.isError && !draftViewQuery.data ? (
            <EmptyState icon={InboxIcon} title={t('common.unexpectedError')} action={
              <Button variant="outline" size="sm" onClick={() => void draftViewQuery.refetch()}>{t('common.retry')}</Button>
            } />
          ) : view === 'drafts' ? (
            draftItems.length === 0 && !draftsQuery.hasPreviousPage ? (
              <EmptyState icon={FileEdit} title={t('inbox.noDrafts')} />
            ) : (
              <div className="space-y-2 max-w-3xl">
                <LoadPrevious query={draftsQuery} />
                {draftItems.map((draft) => (
                  <div key={draft.id} className="flex items-center justify-between gap-3 rounded-xl border border-border/75 bg-background/50 px-4 py-3 transition-colors hover:bg-muted/50">
                    <div className="min-w-0">
                      <p className="text-sm font-medium truncate">{draft.subject || t('inbox.noSubject')}</p>
                      <p className="text-xs text-muted-foreground truncate mt-0.5">
                        {draft.recipients.map((r) => r.email).join(', ') || t('common.none')}
                      </p>
                      {!effectiveInboxId && <p className="text-2xs text-muted-foreground truncate mt-0.5">{inboxMap.get(draft.inboxId)?.email}</p>}
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <Button variant="outline" size="sm" onClick={() => void handleOpenDraft(draft.inboxId, draft.id)}>
                        {t('common.edit')}
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        onClick={async () => {
                          try {
                            await deleteDraft({ data: { inboxId: draft.inboxId, draftId: draft.id } })
                            invalidateMail()
                          } catch {
                            notify(t('common.unexpectedError'), 'error')
                          }
                        }}
                        aria-label={t('common.delete')}
                      >
                        <Trash2 className="size-3.5 text-destructive" />
                      </Button>
                    </div>
                  </div>
                ))}
                <LoadMore query={draftsQuery} />
              </div>
            )
          ) : scheduledItems.length === 0 && !scheduledQuery.hasPreviousPage ? (
            <EmptyState icon={Clock} title={t('inbox.noScheduled')} />
          ) : (
            <div className="space-y-2 max-w-3xl">
              <LoadPrevious query={scheduledQuery} />
              {scheduledItems.map((item) => {
                const when = new Date(item.scheduledAt)
                return (
                  <div key={item.id} className="flex items-center justify-between gap-3 rounded-xl border border-border/75 bg-background/50 px-4 py-3">
                    <div className="min-w-0">
                      <p className="text-sm font-medium truncate">{item.subject || t('inbox.noSubject')}</p>
                      <p className="text-xs text-muted-foreground tabular-nums mt-0.5">
                        {formatDate(when, locale, timezone)} {formatTime(when, locale, timezone)}
                      </p>
                      {!effectiveInboxId && <p className="text-2xs text-muted-foreground truncate mt-0.5">{inboxMap.get(item.inboxId)?.email}</p>}
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={async () => {
                        try {
                          await cancelScheduledMessage({ data: { inboxId: item.inboxId, scheduleId: item.id } })
                          invalidateMail()
                          notify(t('common.savedSuccessfully'), 'success')
                        } catch {
                          notify(t('common.unexpectedError'), 'error')
                        }
                      }}
                    >
                      {t('inbox.cancelSchedule')}
                    </Button>
                  </div>
                )
              })}
              <LoadMore query={scheduledQuery} />
            </div>
          )}
        </div>
      ) : (
        <div
          ref={splitContainerRef}
          style={{ '--inbox-list-width': `${listPct}%` } as CSSProperties}
          className="flex-1 flex min-h-0"
        >
          {/* Left Elevated Pane: Virtualized Message List */}
          <div
            ref={listScrollRef}
            className={cn(
              'w-full lg:w-[var(--inbox-list-width)] lg:shrink-0 rounded-2xl border border-border/80 bg-card card-elevated overflow-y-auto',
              selectedLocator ? 'hidden lg:block' : 'block',
            )}
          >
            <LoadPrevious query={messageListQuery} />
            {messageListQuery.isLoading ? (
              <div className="p-3.5 space-y-2.5">
                <Skeleton className="h-18 w-full rounded-xl" />
                <Skeleton className="h-18 w-full rounded-xl" />
                <Skeleton className="h-18 w-full rounded-xl" />
                <Skeleton className="h-18 w-full rounded-xl" />
              </div>
            ) : messageListQuery.isError && !messageListQuery.data ? (
              <div className="p-4">
                <EmptyState icon={InboxIcon} title={t('common.unexpectedError')} action={
                  <Button variant="outline" size="sm" onClick={() => void messageListQuery.refetch()}>{t('common.retry')}</Button>
                } />
              </div>
            ) : rows.length === 0 ? (
              <div className="p-4">
                <EmptyState icon={isSearching || criteria ? Search : InboxIcon} title={
                  t(isSearching || criteria ? 'inbox.filters.empty' : view === 'inbox' ? 'inbox.noMessages' : 'inbox.emptyFolder')
                } action={criteria ? (
                  <Button variant="outline" size="sm" onClick={() => applyFilter({})}>{t('inbox.filters.clear')}</Button>
                ) : undefined} />
              </div>
            ) : (
              <div style={{ height: `${rowVirtualizer.getTotalSize()}px`, position: 'relative', width: '100%' }}>
                {rowVirtualizer.getVirtualItems().map((vRow) => {
                  const row = rows[vRow.index]!
                  const active = selectedLocator?.messageId === row.id
                  const when = new Date(row.messageAt)
                  const inboxMeta = inboxMap.get(row.inboxId)
                  const outgoing = row.direction === 'outbound'
                  const unread = !outgoing && !row.readAt
                  const address = outgoing ? row.recipientAddress ?? row.fromAddress : row.fromAddress
                  const name = outgoing && row.recipientAddress ? row.recipientName || address : row.fromName || address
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
                      aria-current={active ? 'true' : undefined}
                      className={cn(
                        'relative w-full text-left px-4 py-3 border-b border-border/60 transition-colors cursor-pointer flex items-start gap-2.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40',
                        active ? 'bg-accent/80' : 'hover:bg-muted/60',
                      )}
                    >
                      {active && <span aria-hidden="true" className="absolute left-0 top-2 bottom-2 w-0.5 rounded-r-full bg-primary" />}
                      <EmailAvatar email={address} text={name} size="sm" />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="min-w-0 flex items-baseline gap-1.5">
                            {outgoing && row.recipientAddress && <span className="text-2xs text-muted-foreground shrink-0">{t('inbox.to')}</span>}
                            <span className={`text-sm truncate ${unread ? 'font-semibold text-foreground' : 'font-medium text-foreground/85'}`}>
                              {name}
                            </span>
                          </span>
                          <span className="text-2xs text-muted-foreground tabular-nums shrink-0">
                            {formatDate(when, locale, timezone, { month: 'short', day: 'numeric' })}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5 mt-0.5">
                          {unread && <span aria-hidden="true" className="size-1.5 rounded-full bg-primary shrink-0" />}
                          <span className={`text-xs truncate flex-1 ${unread ? 'font-medium text-foreground' : 'text-foreground/80'}`}>
                            {row.subject || t('inbox.noSubject')}
                          </span>
                          {row.starred && <Star aria-hidden="true" className="size-3.5 fill-warning text-warning shrink-0" />}
                        </div>
                        <div className="flex items-center justify-between gap-2 mt-1">
                          <span className="text-2xs text-muted-foreground truncate">
                            {row.snippet ?? inboxMeta?.email ?? ''}
                          </span>
                          <Badge variant={messageStatusVariant(row.status)} className="py-0">
                            {t(messageStatusKey(row.status))}
                          </Badge>
                        </div>
                      </div>
                    </button>
                  )
                })}
              </div>
            )}
            <LoadMore query={messageListQuery} />
          </div>

          {/* Interactive Draggable Splitter (Desktop) */}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t('inbox.resizePanes')}
            aria-valuemin={MIN_SPLIT_PCT}
            aria-valuemax={MAX_SPLIT_PCT}
            aria-valuenow={Math.round(listPct)}
            tabIndex={0}
            title={t('inbox.resizePanes')}
            onPointerDown={handleSplitPointerDown}
            onDoubleClick={() => updateSplitPct(DEFAULT_SPLIT_PCT)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowLeft') {
                e.preventDefault()
                updateSplitPct(listPct - 2)
              } else if (e.key === 'ArrowRight') {
                e.preventDefault()
                updateSplitPct(listPct + 2)
              } else if (e.key === 'Home') {
                e.preventDefault()
                updateSplitPct(DEFAULT_SPLIT_PCT)
              }
            }}
            className="group/split hidden lg:flex w-3 shrink-0 cursor-col-resize items-center justify-center focus-visible:outline-none"
          >
            <span
              aria-hidden="true"
              className={cn(
                'w-1 rounded-full transition-all duration-150',
                draggingSplit
                  ? 'h-16 bg-primary'
                  : 'h-9 bg-border/80 group-hover/split:h-14 group-hover/split:bg-primary/80 group-focus-visible/split:h-14 group-focus-visible/split:bg-primary',
              )}
            />
          </div>

          {/* Right Elevated Pane: Message Reader & Thread (Flat interior — zero nested shadows) */}
          <div
            className={cn(
              'flex-1 min-w-0 flex-col min-h-0 rounded-2xl border border-border/80 bg-card card-elevated overflow-hidden',
              selectedLocator ? 'flex' : 'hidden lg:flex',
            )}
          >
            {!selectedLocator ? (
              <div className="flex-1 flex items-center justify-center p-8">
                <div className="flex flex-col items-center text-center max-w-xs">
                  <div className="mb-3.5 inline-flex size-12 items-center justify-center rounded-2xl bg-muted text-muted-foreground ring-1 ring-inset ring-border">
                    <MailOpen className="size-5" />
                  </div>
                  <p className="text-sm font-semibold text-foreground">{t('inbox.selectMessage')}</p>
                  <p className="mt-1.5 text-xs text-muted-foreground leading-relaxed">{t('inbox.selectMessageHint')}</p>
                </div>
              </div>
            ) : detailQuery.isLoading || !detail ? (
              <div className="p-6 space-y-4">
                <Skeleton className="h-7 w-2/3 rounded-lg" />
                <Skeleton className="h-4 w-1/2 rounded-lg" />
                <Skeleton className="h-48 w-full rounded-xl" />
              </div>
            ) : (
              <>
                {/* Detail Toolbar */}
                <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3 border-b border-border/70 shrink-0">
                  <div className="flex items-center gap-1.5">
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="lg:hidden"
                      onClick={() => setSelectedLocator(null)}
                      aria-label={t('common.back')}
                    >
                      <ArrowLeft className="size-4" />
                    </Button>
                    {canCompose && (
                      <>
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
                      </>
                    )}
                  </div>

                  <div className="flex items-center gap-1">
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => toggleState({ read: !detail.readAt })}
                      title={detail.readAt ? t('inbox.markUnread') : t('inbox.markRead')}
                      aria-label={detail.readAt ? t('inbox.markUnread') : t('inbox.markRead')}
                    >
                      {detail.readAt ? <Mail className="size-4" /> : <MailOpen className="size-4" />}
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => toggleState({ starred: !detail.starred })}
                      title={detail.starred ? t('inbox.unstar') : t('inbox.star')}
                      aria-label={detail.starred ? t('inbox.unstar') : t('inbox.star')}
                      aria-pressed={Boolean(detail.starred)}
                    >
                      <Star className={`size-4 ${detail.starred ? 'fill-warning text-warning' : ''}`} />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => toggleState({ archived: !detail.archivedAt })}
                      title={detail.archivedAt ? t('inbox.unarchive') : t('inbox.archive')}
                      aria-label={detail.archivedAt ? t('inbox.unarchive') : t('inbox.archive')}
                    >
                      <Archive className="size-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => {
                        setDetailsTab('headers')
                        setDetailsOpen(true)
                      }}
                      title={t('inbox.messageDetails')}
                      aria-label={t('inbox.messageDetails')}
                    >
                      <FileCode2 className="size-4" />
                    </Button>
                  </div>
                </div>

                {/* Message Body + Thread */}
                <div className="flex-1 overflow-y-auto px-5 py-5 sm:px-6 sm:py-6 space-y-5">
                  <div className="space-y-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="flex items-start gap-3 min-w-0">
                        <EmailAvatar email={detail.fromAddress} text={detail.fromName || detail.fromAddress} size="md" />
                        <div className="min-w-0">
                          <h2 className="text-lg font-bold leading-snug">
                            {detail.subject || t('inbox.noSubject')}
                          </h2>
                          <p className="text-xs text-muted-foreground mt-0.5">
                            <span className="font-medium text-foreground">
                              {detail.fromName || detail.fromAddress}
                            </span>
                            {detail.fromName && <span className="ml-1">&lt;{detail.fromAddress}&gt;</span>}
                          </p>
                          {detail.recipients.length > 0 && (
                            <p className="text-xs text-muted-foreground mt-0.5">
                              <span>{t('inbox.to')}: </span>
                              <span>
                                {detail.recipients
                                  .filter((r) => r.kind === 'to')
                                  .map((r) => r.email)
                                  .join(', ')}
                              </span>
                            </p>
                          )}
                        </div>
                      </div>
                      <div className="flex flex-col items-end gap-1.5 shrink-0">
                        <Badge variant={messageStatusVariant(detail.status)}>
                          {t(messageStatusKey(detail.status))}
                        </Badge>
                        <span className="text-2xs text-muted-foreground tabular-nums">
                          {formatDate(new Date(detail.messageAt), locale, timezone)}{' '}
                          {formatTime(new Date(detail.messageAt), locale, timezone)}
                        </span>
                      </div>
                    </div>

                    {/* Assigned Labels + Autocomplete Input */}
                    <div className="flex flex-wrap items-center gap-1.5 pt-1">
                      {detail.labels.map((lbl) => (
                        <span
                          key={lbl.id}
                          className="inline-flex items-center gap-1 rounded-full bg-accent pl-2.5 pr-1.5 py-0.5 text-2xs font-medium text-accent-foreground"
                        >
                          <Tag className="size-2.5 shrink-0" />
                          <span>{lbl.name}</span>
                          <button
                            type="button"
                            onClick={() => void handleToggleLabel(lbl.id, false)}
                            aria-label={`${t('inbox.removeLabel')} ${lbl.name}`}
                            className="inline-flex size-3.5 items-center justify-center rounded-full hover:bg-foreground/10 cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                          >
                            <X className="size-2.5" />
                          </button>
                        </span>
                      ))}

                      <div className="relative">
                        <Input
                          value={newLabelName}
                          role="combobox"
                          aria-expanded={labelMenuOpen}
                          aria-autocomplete="list"
                          aria-label={t('inbox.addLabel')}
                          placeholder={t('inbox.addLabel')}
                          className="h-6.5 w-36 rounded-full text-2xs px-2.5"
                          onFocus={() => {
                            setLabelMenuOpen(true)
                            setHighlightedLabelIdx(0)
                          }}
                          onBlur={() => {
                            setLabelMenuOpen(false)
                          }}
                          onChange={(e) => {
                            setNewLabelName(e.target.value)
                            setLabelMenuOpen(true)
                            setHighlightedLabelIdx(0)
                          }}
                          onKeyDown={(e) => {
                            const totalOptions = labelSuggestions.items.length + (labelSuggestions.canCreate ? 1 : 0)
                            if (e.key === 'ArrowDown') {
                              e.preventDefault()
                              setLabelMenuOpen(true)
                              if (totalOptions > 0) setHighlightedLabelIdx((prev) => (prev + 1) % totalOptions)
                            } else if (e.key === 'ArrowUp') {
                              e.preventDefault()
                              if (totalOptions > 0) setHighlightedLabelIdx((prev) => (prev - 1 + totalOptions) % totalOptions)
                            } else if (e.key === 'Escape') {
                              setLabelMenuOpen(false)
                            } else if (e.key === 'Enter') {
                              e.preventDefault()
                              if (labelMenuOpen && highlightedLabelIdx < labelSuggestions.items.length) {
                                const target = labelSuggestions.items[highlightedLabelIdx]
                                if (target) {
                                  void handleToggleLabel(target.id, true)
                                  setNewLabelName('')
                                  setLabelMenuOpen(false)
                                }
                              } else if (labelSuggestions.trimmed) {
                                void handleCreateLabel(labelSuggestions.trimmed)
                              }
                            }
                          }}
                        />

                        {labelMenuOpen && (labelSuggestions.items.length > 0 || labelSuggestions.canCreate) && (
                          <div
                            role="listbox"
                            className="absolute left-0 top-full z-30 mt-1.5 w-52 max-h-52 overflow-y-auto rounded-xl border border-border bg-popover p-1 text-popover-foreground overlay-elevated"
                          >
                            {labelSuggestions.items.map((lbl, idx) => (
                              <button
                                key={lbl.id}
                                type="button"
                                role="option"
                                aria-selected={idx === highlightedLabelIdx}
                                onMouseDown={(e) => {
                                  e.preventDefault()
                                  void handleToggleLabel(lbl.id, true)
                                  setNewLabelName('')
                                  setLabelMenuOpen(false)
                                }}
                                onMouseEnter={() => setHighlightedLabelIdx(idx)}
                                className={cn(
                                  'w-full flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors cursor-pointer',
                                  idx === highlightedLabelIdx ? 'bg-accent text-accent-foreground' : 'hover:bg-muted',
                                )}
                              >
                                <Tag className="size-3 shrink-0 opacity-70" />
                                <span className="truncate">{lbl.name}</span>
                              </button>
                            ))}
                            {labelSuggestions.canCreate && (
                              <button
                                type="button"
                                role="option"
                                aria-selected={highlightedLabelIdx === labelSuggestions.items.length}
                                onMouseDown={(e) => {
                                  e.preventDefault()
                                  void handleCreateLabel(labelSuggestions.trimmed)
                                }}
                                onMouseEnter={() => setHighlightedLabelIdx(labelSuggestions.items.length)}
                                className={cn(
                                  'w-full flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium transition-colors cursor-pointer',
                                  highlightedLabelIdx === labelSuggestions.items.length
                                    ? 'bg-accent text-accent-foreground'
                                    : 'text-primary hover:bg-muted',
                                )}
                              >
                                <Plus className="size-3 shrink-0" />
                                <span className="truncate">
                                  {t('inbox.createLabelNamed', { name: labelSuggestions.trimmed })}
                                </span>
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    </div>

                    <Separator />

                    {/* External Images Privacy Guard */}
                    {detail.remoteImageCount > 0 && !detail.remoteImagesLoaded && (
                      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-border/80 bg-muted/45 px-3.5 py-2.5 text-xs">
                        <div className="flex items-center gap-2 text-muted-foreground min-w-0">
                          <ImageOff className="size-3.5 shrink-0 text-foreground/75" />
                          <span>{t('inbox.remoteImagesBlocked', { count: detail.remoteImageCount })}</span>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-7 px-2.5 text-xs"
                            onClick={() =>
                              setAllowedRemoteIds((prev) => (prev.includes(detail.id) ? prev : [...prev, detail.id]))
                            }
                          >
                            {t('inbox.loadRemoteImages')}
                          </Button>
                          <Link
                            to="/settings"
                            search={{ tab: 'preferences' }}
                            className="text-xs font-medium text-muted-foreground hover:text-foreground underline-offset-2 hover:underline"
                          >
                            {t('nav.settings')}
                          </Link>
                        </div>
                      </div>
                    )}

                    {/* Sanitized HTML or Plain Text */}
                    {detail.sanitizedHtml ? (
                      <div
                        className="mail-prose overflow-x-auto break-words"
                        dangerouslySetInnerHTML={{ __html: detail.sanitizedHtml }}
                      />
                    ) : (
                      <pre className="whitespace-pre-wrap font-sans text-sm leading-relaxed text-foreground">
                        {detail.textBody || ''}
                      </pre>
                    )}

                    {/* Attachments */}
                    {detail.attachments.length > 0 && (
                      <div className="space-y-2.5 pt-4 border-t border-border/70">
                        <p className="text-xs font-medium text-muted-foreground inline-flex items-center gap-1.5">
                          <Paperclip className="size-3.5" />
                          <span>{t('inbox.attachments')}</span>
                        </p>
                        <div className="flex flex-wrap gap-2">
                          {detail.attachments.map((att) => (
                            <a
                              key={att.id}
                              href={`/api/attachments/${encodeURIComponent(att.id)}?inboxId=${encodeURIComponent(detail.inboxId)}`}
                              className="inline-flex items-center gap-2 rounded-xl border border-border/80 bg-muted/40 px-3 py-2 text-xs transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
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
                  </div>

                  {/* Thread messages selector */}
                  {(threadQuery.data?.messages.length ?? 0) > 1 && (
                    <div className="space-y-2.5 pt-4 border-t border-border/70">
                      <p className="eyebrow">
                        {t('common.countItems', { count: threadQuery.data!.messages.length })}
                      </p>
                      <div className="space-y-1.5">
                        {threadQuery.data!.messages.map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            onClick={() => setSelectedLocator({ inboxId: item.inboxId, messageId: item.id })}
                            aria-current={item.id === detail.id ? 'true' : undefined}
                            className={cn(
                              'w-full flex items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 text-left text-xs transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                              item.id === detail.id
                                ? 'border-primary/40 bg-accent font-medium'
                                : 'border-border/70 bg-muted/30 hover:bg-muted/70',
                            )}
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <EmailAvatar email={item.fromAddress} text={item.fromName || item.fromAddress} size="xs" />
                              <span className="truncate">{item.fromName || item.fromAddress}</span>
                            </div>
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
        onOpenChange={(next) => {
          setComposeOpen(next)
          if (!next && routeSearch.compose) {
            void navigate({
              to: '/inbox',
              search: (prev) => ({ ...prev, compose: undefined }),
              replace: true,
            })
          }
        }}
        mode={composeMode}
        inboxes={inboxes}
        onSuccess={invalidateMail}
      />

      {/* Message Details & Raw Source Modal */}
      <Dialog open={detailsOpen} onOpenChange={setDetailsOpen}>
        <DialogContent className="max-w-3xl" padded={false}>
          <DialogHeader
            className="border-b px-6 py-4"
            icon={<TintedIcon icon={FileCode2} tone="neutral" />}
          >
            <DialogTitle>{t('inbox.messageDetails')}</DialogTitle>
          </DialogHeader>

          <DialogBody className="max-h-[75vh] overflow-y-auto space-y-4">
            <div className="inline-flex items-center rounded-xl border border-border/75 bg-muted/70 p-1 gap-0.5">
              <button
                type="button"
                onClick={() => setDetailsTab('headers')}
                className={cn(
                  'rounded-lg px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer',
                  detailsTab === 'headers'
                    ? 'bg-card text-foreground ring-1 ring-border/75 font-semibold'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {t('inbox.headersTab')}
              </button>
              <button
                type="button"
                onClick={() => setDetailsTab('raw')}
                className={cn(
                  'rounded-lg px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer',
                  detailsTab === 'raw'
                    ? 'bg-card text-foreground ring-1 ring-border/75 font-semibold'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {t('inbox.rawSourceTab')}
              </button>
            </div>

            {detail && detailsTab === 'headers' && (
              <div className="space-y-4">
                <div className="rounded-xl border border-border/80 divide-y divide-border/70 text-xs">
                  <div className="grid grid-cols-[120px_1fr] gap-3 px-3.5 py-2.5">
                    <span className="text-muted-foreground font-medium">{t('inbox.subjectPlaceholder')}</span>
                    <span className="font-medium break-words">{detail.subject || t('inbox.noSubject')}</span>
                  </div>
                  <div className="grid grid-cols-[120px_1fr] gap-3 px-3.5 py-2.5">
                    <span className="text-muted-foreground font-medium">{t('inbox.from')}</span>
                    <span className="font-mono break-all">
                      {detail.fromName ? `${detail.fromName} <${detail.fromAddress}>` : detail.fromAddress}
                    </span>
                  </div>
                  {(['to', 'cc', 'bcc'] as const).map((kind) => {
                    const list = detail.recipients.filter((r) => r.kind === kind)
                    if (list.length === 0) return null
                    return (
                      <div key={kind} className="grid grid-cols-[120px_1fr] gap-3 px-3.5 py-2.5">
                        <span className="text-muted-foreground font-medium">{t(`inbox.${kind}`)}</span>
                        <span className="font-mono break-all">
                          {list.map((r) => (r.name ? `${r.name} <${r.email}>` : r.email)).join(', ')}
                        </span>
                      </div>
                    )
                  })}
                  <div className="grid grid-cols-[120px_1fr] gap-3 px-3.5 py-2.5">
                    <span className="text-muted-foreground font-medium">{t('common.date')}</span>
                    <span className="tabular-nums">
                      {formatDate(new Date(detail.messageAt), locale, timezone)}{' '}
                      {formatTime(new Date(detail.messageAt), locale, timezone)}
                    </span>
                  </div>
                  <div className="grid grid-cols-[120px_1fr] gap-3 px-3.5 py-2.5 items-center">
                    <span className="text-muted-foreground font-medium">{t('common.status')}</span>
                    <div>
                      <Badge variant={messageStatusVariant(detail.status)}>
                        {t(messageStatusKey(detail.status))}
                      </Badge>
                    </div>
                  </div>
                  {detail.messageId && (
                    <div className="grid grid-cols-[120px_1fr] gap-3 px-3.5 py-2.5 items-center">
                      <span className="text-muted-foreground font-medium">Message-ID</span>
                      <div className="flex items-center justify-between gap-2 min-w-0">
                        <span className="font-mono text-[11px] break-all">{detail.messageId}</span>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          className="shrink-0"
                          onClick={() => void copyText(detail.messageId!)}
                          aria-label={t('common.copy')}
                        >
                          <Copy className="size-3.5" />
                        </Button>
                      </div>
                    </div>
                  )}
                  {detail.inReplyTo && (
                    <div className="grid grid-cols-[120px_1fr] gap-3 px-3.5 py-2.5">
                      <span className="text-muted-foreground font-medium">In-Reply-To</span>
                      <span className="font-mono text-[11px] break-all">{detail.inReplyTo}</span>
                    </div>
                  )}
                  {detail.references.length > 0 && (
                    <div className="grid grid-cols-[120px_1fr] gap-3 px-3.5 py-2.5">
                      <span className="text-muted-foreground font-medium">References</span>
                      <span className="font-mono text-[11px] break-all">{detail.references.join(' ')}</span>
                    </div>
                  )}
                </div>

                {detailHeaderEntries.length > 0 && (
                  <div className="space-y-2">
                    <p className="eyebrow">{t('inbox.headersTab')}</p>
                    <div className="rounded-xl border border-border/80 divide-y divide-border/70 max-h-64 overflow-y-auto text-xs">
                      {detailHeaderEntries.map((entry, idx) => (
                        <div key={`${entry.name}-${idx}`} className="grid grid-cols-[160px_1fr] gap-3 px-3.5 py-2">
                          <span className="font-mono text-[11px] text-muted-foreground break-all">{entry.name}</span>
                          <span className="font-mono text-[11px] break-all">{entry.value}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {detailsTab === 'raw' && (
              <div className="space-y-3">
                {rawSourceQuery.isLoading ? (
                  <div className="space-y-2">
                    <Skeleton className="h-8 w-full rounded-lg" />
                    <Skeleton className="h-64 w-full rounded-xl" />
                  </div>
                ) : rawSourceQuery.isError ? (
                  <Alert variant="destructive">
                    <AlertDescription>{t('common.unexpectedError')}</AlertDescription>
                  </Alert>
                ) : !rawSourceQuery.data?.available ? (
                  <p className="text-xs text-muted-foreground">{t('inbox.rawSourceUnavailable')}</p>
                ) : (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-xs text-muted-foreground tabular-nums">
                        <span>
                          {formatNumber(Math.max(1, Math.round(rawSourceQuery.data.sizeBytes / 1024)), locale)} KB
                        </span>
                        {rawSourceQuery.data.truncated && (
                          <Badge variant="warning">{t('inbox.rawSourceTruncated')}</Badge>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5">
                        <Button
                          type="button"
                          variant={wrapRawLines ? 'secondary' : 'outline'}
                          size="sm"
                          onClick={() => setWrapRawLines((prev) => !prev)}
                        >
                          <WrapText className="size-3.5" />
                          <span>{t('inbox.wrapLines')}</span>
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => void copyText(rawSourceQuery.data!.raw)}
                        >
                          <Copy className="size-3.5" />
                          <span>{t('common.copy')}</span>
                        </Button>
                      </div>
                    </div>
                    <pre
                      className={cn(
                        'rounded-xl border border-border/80 bg-muted/35 p-4 font-mono text-[11px] leading-relaxed max-h-[52vh] overflow-auto select-text',
                        wrapRawLines ? 'whitespace-pre-wrap break-all' : 'whitespace-pre',
                      )}
                    >
                      {rawSourceQuery.data.raw}
                    </pre>
                  </>
                )}
              </div>
            )}
          </DialogBody>
        </DialogContent>
      </Dialog>
    </div>
  )
}
