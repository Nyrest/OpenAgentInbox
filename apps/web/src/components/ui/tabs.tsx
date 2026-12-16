import { CatchBoundary } from '@tanstack/react-router'
import { Tabs as TabsPrimitive } from 'radix-ui'
import { startTransition, Suspense, type ComponentProps } from 'react'
import { useTranslation } from 'react-i18next'
import { Skeleton } from './skeleton'
import { cn } from '@/lib/utils'

export function Tabs({ className, onValueChange, ...props }: ComponentProps<typeof TabsPrimitive.Root>) {
  return <TabsPrimitive.Root data-slot="tabs" onValueChange={value => startTransition(() => onValueChange?.(value))} className={cn('flex flex-col gap-5', className)} {...props} />
}

export function TabsList({ className, ...props }: ComponentProps<typeof TabsPrimitive.List>) {
  return (
    <TabsPrimitive.List
      data-slot="tabs-list"
      className={cn(
        'bg-muted/85 text-muted-foreground inline-flex min-h-10 w-fit max-w-full flex-wrap items-center justify-start rounded-xl border border-border/60 p-1 gap-1',
        className,
      )}
      {...props}
    />
  )
}

export function TabsTrigger({ className, prefetch, ...props }: ComponentProps<typeof TabsPrimitive.Trigger> & { prefetch?: () => void }) {
  return (
    <TabsPrimitive.Trigger
      data-slot="tabs-trigger"
      onMouseEnter={prefetch}
      onFocus={prefetch}
      className={cn(
        'inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-lg px-3.5 py-1.5 text-xs font-medium transition-[color,background-color] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50 hover:text-foreground data-[state=active]:bg-card data-[state=active]:text-foreground data-[state=active]:ring-1 data-[state=active]:ring-border/70 cursor-pointer',
        className,
      )}
      {...props}
    />
  )
}

function PanelError() {
  const { t } = useTranslation()
  return <p role="alert" className="text-sm text-destructive">{t('common.unexpectedError')}</p>
}

export function PanelPending() {
  const { t } = useTranslation()
  return <div role="status" aria-label={t('common.loading')}><Skeleton className="h-44 w-full rounded-xl" /></div>
}

export function TabsContent({ className, children, loading, failed, ...props }: ComponentProps<typeof TabsPrimitive.Content> & {
  loading?: boolean
  failed?: boolean
}) {
  return (
    <TabsPrimitive.Content data-slot="tabs-content" className={cn('outline-none', className)} {...props}>
      <CatchBoundary getResetKey={() => props.value} errorComponent={PanelError}>
        <Suspense fallback={<PanelPending />}>
          {failed ? <PanelError /> : loading ? <PanelPending /> : children}
        </Suspense>
      </CatchBoundary>
    </TabsPrimitive.Content>
  )
}
