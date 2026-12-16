import { formatDate } from '@openagentinbox/i18n'
import { useSuspenseInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { Cpu } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { StatusPulse, TintedIcon } from '@/components/brand-icons'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useToast } from '@/components/ui/toast'
import { usePreferences } from '@/lib/preferences'
import { mcpSubscriptionsOptions } from '@/lib/queries/developer'
import { revokeMcpEventSubscription } from '@/server/events.functions'

const statusLabels = {
  revoked: 'developer.keyRevoked',
  expired: 'developer.mcpExpired',
  active: 'common.active',
  inactive: 'common.inactive',
} as const

function CompactLabel({ children }: { children: string }) {
  return <span aria-hidden className="mb-1 block font-sans font-medium text-muted-foreground @4xl:hidden">{children}</span>
}

export function McpSubscriptions({ organizationId }: { organizationId: string }) {
  const { t } = useTranslation()
  const { locale, timezone } = usePreferences()
  const { notify } = useToast()
  const queryClient = useQueryClient()
  const subscriptions = useSuspenseInfiniteQuery({ ...mcpSubscriptionsOptions(organizationId), refetchInterval: 30_000 })
  const rows = subscriptions.data?.pages.flatMap(page => page.items) ?? []
  const revoke = useMutation({
    mutationFn: (subscriptionId: string) => revokeMcpEventSubscription({ data: { organizationId, subscriptionId } }),
    onSuccess: () => notify(t('common.savedSuccessfully'), 'success'),
    onError: () => notify(t('common.unexpectedError'), 'error'),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['mcp-event-subs', organizationId] }),
  })
  const timestamp = (value: Date) => formatDate(new Date(value), locale, timezone, {
    dateStyle: 'medium', timeStyle: 'short',
  })

  return (
    <Card className="min-w-0">
      <CardHeader className="flex-row items-center gap-2.5 space-y-0 border-b pb-4">
        <TintedIcon icon={Cpu} tone="neutral" size="sm" />
        <CardTitle>{t('developer.mcpSubscriptions')}</CardTitle>
      </CardHeader>
      <CardContent className="@container space-y-3 pt-2">
        {subscriptions.isError && (
          <div role="alert" className="flex items-center gap-2 text-sm">
            {t('common.unexpectedError')}
            <Button size="sm" variant="outline" onClick={() => void subscriptions.refetch()}>{t('common.retry')}</Button>
          </div>
        )}
        {rows.length === 0 ? (
          !subscriptions.isError && <p role="status" className="py-4 text-center text-xs text-muted-foreground">
            {t('developer.noMcpSubscriptions')}
          </p>
        ) : (
          <Table className="@max-4xl:block">
            <TableHeader className="@max-4xl:sr-only">
              <TableRow>
                <TableHead>{t('developer.mcpEvent')}</TableHead>
                <TableHead>{t('developer.mcpHost')}</TableHead>
                <TableHead>{t('developer.mcpPrincipal')}</TableHead>
                <TableHead>{t('common.status')}</TableHead>
                <TableHead>{t('developer.mcpRefreshBefore')}</TableHead>
                <TableHead>{t('developer.mcpLastDelivery')}</TableHead>
                <TableHead className="text-right">{t('common.actions')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody className="@max-4xl:block">
              {rows.map(sub => (
                <TableRow key={sub.id} className="@max-4xl:grid @max-4xl:grid-cols-[minmax(0,1fr)_auto] @max-4xl:items-center @max-4xl:gap-3 @max-4xl:py-3 @max-4xl:[&>td]:p-0">
                  <TableCell>
                    <Badge variant="outline" className="font-mono @max-4xl:max-w-full @max-4xl:break-all @max-4xl:whitespace-normal">
                      {sub.name}
                    </Badge>
                  </TableCell>
                  <TableCell className="col-span-2 break-all font-mono text-xs @4xl:max-w-56">
                    <CompactLabel>{t('developer.mcpHost')}</CompactLabel>
                    {sub.host}
                  </TableCell>
                  <TableCell className="col-span-2 text-xs wrap-anywhere @4xl:max-w-48">
                    <CompactLabel>{t('developer.mcpPrincipal')}</CompactLabel>
                    {sub.principalName}
                  </TableCell>
                  <TableCell className="col-start-2 row-start-1">
                    <StatusPulse tone={sub.status === 'active' ? 'healthy' : 'neutral'} label={t(statusLabels[sub.status])} />
                  </TableCell>
                  <TableCell className="col-span-2 text-xs tabular-nums">
                    <CompactLabel>{t('developer.mcpRefreshBefore')}</CompactLabel>
                    {timestamp(sub.expiresAt)}
                  </TableCell>
                  <TableCell className="text-xs tabular-nums">
                    <CompactLabel>{t('developer.mcpLastDelivery')}</CompactLabel>
                    {sub.lastDeliveryAt ? (
                      <>
                        <StatusPulse
                          tone={sub.lastResponseStatus && sub.lastResponseStatus >= 200 && sub.lastResponseStatus < 300 ? 'healthy' : 'error'}
                          label={sub.lastResponseStatus ? t('developer.httpStatus', { code: sub.lastResponseStatus }) : t('common.failed')}
                        />
                        <p className="mt-1 text-muted-foreground">{timestamp(sub.lastDeliveryAt)}</p>
                      </>
                    ) : t('common.notAvailable')}
                  </TableCell>
                  <TableCell className="text-right">
                    {(sub.status === 'active' || sub.status === 'inactive') && (
                      <Button variant="ghost" size="sm" className="text-destructive hover:bg-destructive-soft hover:text-destructive"
                        loading={revoke.isPending && revoke.variables === sub.id} disabled={revoke.isPending} onClick={() => revoke.mutate(sub.id)}>
                        {t('common.revoke')}
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        {subscriptions.hasNextPage && (
          <Button size="sm" variant="outline" loading={subscriptions.isFetchingNextPage} disabled={subscriptions.isFetching} onClick={() => void subscriptions.fetchNextPage()}>
            {t('inbox.loadMore')}
          </Button>
        )}
      </CardContent>
    </Card>
  )
}
