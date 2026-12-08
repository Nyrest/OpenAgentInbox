import { formatRelativeTime, type Locale } from '@openagentinbox/i18n'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { Bell } from 'lucide-react'
import { useId, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import { useToast } from '@/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { usePreferences } from '@/lib/preferences'
import { cn } from '@/lib/utils'
import { useWorkspace } from '@/lib/workspace'
import {
  getUnreadNotificationCount, listNotifications, markAllNotificationsRead, markNotificationsRead,
} from '@/server/notifications.functions'
import { getInvitedUserLink } from '@/server/org.functions'

type Notification = Awaited<ReturnType<typeof listNotifications>>['items'][number]
const breakpoint = '(min-width: 48rem)'

function subscribeToDesktop(update: () => void) {
  const media = window.matchMedia(breakpoint)
  media.addEventListener('change', update)
  return () => media.removeEventListener('change', update)
}

function relativeTime(date: Date, locale: Locale) {
  const minutes = Math.max(0, Math.floor((Date.now() - date.getTime()) / 60_000))
  if (minutes < 60) return formatRelativeTime(-minutes, 'minute', locale)
  if (minutes < 1440) return formatRelativeTime(-Math.floor(minutes / 60), 'hour', locale)
  return formatRelativeTime(-Math.floor(minutes / 1440), 'day', locale)
}

export function NotificationMenu() {
  const { t } = useTranslation()
  const { locale } = usePreferences()
  const { notify } = useToast()
  const { setOrganizationId } = useWorkspace()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const badgeId = useId()
  const [open, setOpen] = useState(false)
  const [markingAll, setMarkingAll] = useState(false)
  const isDesktop = useSyncExternalStore(subscribeToDesktop, () => window.matchMedia(breakpoint).matches, () => true)
  const unread = useQuery({
    queryKey: ['notifications', 'unread'],
    queryFn: () => getUnreadNotificationCount(),
    refetchInterval: 60_000,
    refetchOnWindowFocus: 'always',
  })
  const feed = useInfiniteQuery({
    queryKey: ['notifications', 'feed'],
    queryFn: ({ pageParam }) => listNotifications({ data: { limit: 25, cursor: pageParam } }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    enabled: open,
  })

  function refresh() {
    void queryClient.invalidateQueries({ queryKey: ['notifications'] })
  }

  async function markAll() {
    setMarkingAll(true)
    try {
      await markAllNotificationsRead()
      refresh()
    } catch {
      notify(t('common.unexpectedError'), 'error')
    } finally {
      setMarkingAll(false)
    }
  }

  async function openNotification(item: Notification) {
    setOpen(false)
    try {
      if (!item.readAt) {
        await markNotificationsRead({ data: { ids: [item.id] } })
        refresh()
      }
      if (item.kind === 'organization.invitation') {
        const link = await getInvitedUserLink({ data: { invitationId: item.data.invitationId } })
        if (link) window.location.assign(link)
        else notify(t('invitation.unavailable'), 'error')
      } else {
        if (item.organizationId) setOrganizationId(item.organizationId)
        if (item.kind === 'domain.ready') {
          void queryClient.invalidateQueries({ queryKey: ['domain-summaries'] })
          await navigate({ to: '/domains' })
        } else {
          await navigate({
            to: '/inbox',
            search: { view: 'sent', inboxId: item.data.inboxId, messageId: item.data.messageId },
          })
        }
      }
    } catch {
      notify(t('common.unexpectedError'), 'error')
    }
  }

  const unreadCount = unread.data ?? 0
  const items = feed.data?.pages.flatMap((page) => page.items) ?? []
  const Trigger = isDesktop ? DropdownMenuTrigger : SheetTrigger
  const trigger = (
    <Tooltip>
      <TooltipTrigger asChild>
        <Trigger asChild>
          <Button variant="ghost" size="icon-sm" className="relative" aria-label={t('notifications.title')}
            aria-describedby={unreadCount > 0 ? badgeId : undefined}>
            <Bell className="size-4" />
            {unreadCount > 0 && (
              <span id={badgeId} className="absolute top-0 right-0 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-primary px-0.5 text-[9px] leading-none text-primary-foreground">
                {unreadCount > 9 ? '9+' : new Intl.NumberFormat(locale).format(unreadCount)}
              </span>
            )}
          </Button>
        </Trigger>
      </TooltipTrigger>
      <TooltipContent>{t('notifications.title')}</TooltipContent>
    </Tooltip>
  )

  const rows = (
    <div className="min-h-0 max-h-[480px] overflow-y-auto overscroll-contain">
      {feed.isPending ? (
        <div role="status" aria-label={t('common.loading')}>
          {[0, 1, 2].map((index) => (
            <div key={index} className="space-y-2 px-6 py-3 motion-safe:animate-pulse">
              <div className="h-3 w-3/4 rounded bg-muted" />
              <div className="h-2 w-1/2 rounded bg-muted" />
            </div>
          ))}
        </div>
      ) : feed.isError && !items.length ? (
        <p role="alert" className="px-3 py-6 text-center text-sm text-muted-foreground">{t('common.unexpectedError')}</p>
      ) : !items.length ? (
        <p className="px-3 py-6 text-center text-sm text-muted-foreground">{t('notifications.empty')}</p>
      ) : items.map((item) => {
        const title = item.kind === 'organization.invitation'
          ? t('notifications.invitation.title', { inviter: item.data.inviterName, organization: item.data.organizationName })
          : item.kind === 'domain.ready'
            ? t('notifications.domainReady.title', { domain: item.data.domainName })
            : t('notifications.deliveryFailed.title')
        const body = item.kind === 'organization.invitation'
          ? t('notifications.invitation.body', { role: t(`settings.roles.${item.data.role}`) })
          : item.kind === 'message.delivery_failed'
            ? t('notifications.deliveryFailed.body', { recipient: item.data.recipient ?? t('common.unknown'), subject: item.data.subject })
            : null
        const content = (
          <>
            <span aria-hidden="true" className={cn('mt-1.5 size-2 shrink-0 rounded-full', !item.readAt && 'bg-primary')} />
            <span className="min-w-0 flex-1 space-y-0.5">
              <span className="block break-words text-sm font-medium">{title}</span>
              {body && <span className="block truncate text-xs text-muted-foreground">{body}</span>}
              <time className="block text-xs text-muted-foreground" dateTime={item.createdAt.toISOString()}>
                {relativeTime(item.createdAt, locale)}
              </time>
            </span>
          </>
        )
        return isDesktop ? (
          <DropdownMenuItem key={item.id} className="items-start" onSelect={(event) => {
            event.preventDefault()
            void openNotification(item)
          }}>{content}</DropdownMenuItem>
        ) : (
          <button type="button" key={item.id} onClick={() => void openNotification(item)}
            className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-muted focus-visible:outline-ring">
            {content}
          </button>
        )
      })}
      {feed.hasNextPage && (isDesktop ? (
        <DropdownMenuItem disabled={feed.isFetchingNextPage} onSelect={(event) => {
          event.preventDefault()
          void feed.fetchNextPage()
        }}>{t('inbox.loadMore')}</DropdownMenuItem>
      ) : (
        <Button variant="ghost" size="sm" disabled={feed.isFetchingNextPage} onClick={() => void feed.fetchNextPage()}>
          {t('inbox.loadMore')}
        </Button>
      ))}
    </div>
  )

  return isDesktop ? (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      {trigger}
      <DropdownMenuContent align="end"
        className="flex max-h-[var(--radix-dropdown-menu-content-available-height)] w-[360px] max-w-[calc(100vw-1rem)] flex-col"
        aria-label={t('notifications.title')}>
        <div className="flex items-center justify-between gap-2 px-1">
          <DropdownMenuLabel className="text-sm text-foreground">{t('notifications.title')}</DropdownMenuLabel>
          <DropdownMenuItem className="text-xs text-primary" disabled={!unreadCount || markingAll} onSelect={(event) => {
            event.preventDefault()
            void markAll()
          }}>{t('notifications.markAllRead')}</DropdownMenuItem>
        </div>
        {rows}
      </DropdownMenuContent>
    </DropdownMenu>
  ) : (
    <Sheet open={open} onOpenChange={setOpen}>
      {trigger}
      <SheetContent side="right" className="w-[360px] gap-2 px-3 py-3" aria-describedby={undefined}>
        <div className="flex flex-wrap items-center justify-between gap-1 pr-10">
          <SheetTitle className="text-sm font-semibold">{t('notifications.title')}</SheetTitle>
          <Button variant="ghost" size="sm" className="text-xs text-primary" disabled={!unreadCount || markingAll}
            onClick={() => void markAll()}>
            {t('notifications.markAllRead')}
          </Button>
        </div>
        {rows}
      </SheetContent>
    </Sheet>
  )
}
