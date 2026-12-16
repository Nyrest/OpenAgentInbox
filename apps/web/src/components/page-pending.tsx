import { Skeleton } from '@/components/ui/skeleton'

export function PagePending({ layout = 'list' }: { layout?: 'list' | 'settings' | 'inbox' | 'metrics' }) {
  return (
    <div className="workspace-page" data-testid="page-pending" aria-hidden="true">
      <Skeleton className="h-8 w-44 rounded-lg" />
      {layout === 'metrics' && (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {[1, 2, 3, 4].map(key => <Skeleton key={key} className="h-28 rounded-xl" />)}
        </div>
      )}
      {layout === 'settings' && <Skeleton className="h-10 w-72 max-w-full rounded-xl" />}
      <div className={layout === 'inbox' ? 'grid gap-4 lg:grid-cols-[36%_1fr]' : undefined}>
        <div className="space-y-3">
          {[1, 2, 3, 4].map(key => <Skeleton key={key} className="h-16 rounded-xl" />)}
        </div>
        {layout === 'inbox' && <Skeleton className="hidden h-[65vh] rounded-xl lg:block" />}
      </div>
    </div>
  )
}

export function SettingsPending() {
  return <PagePending layout="settings" />
}

export function MetricsPending() {
  return <PagePending layout="metrics" />
}

export function InboxPending() {
  return <PagePending layout="inbox" />
}
