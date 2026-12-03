import type { LucideIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { TintedIcon, type IconTone } from './brand-icons'

export function PageHeader({
  title,
  description,
  icon,
  tone = 'indigo',
  badge,
  actions,
}: {
  title: string
  description?: string
  icon?: LucideIcon
  tone?: IconTone
  badge?: ReactNode
  actions?: ReactNode
}) {
  return (
    <div className="flex flex-col gap-3.5 sm:flex-row sm:items-center sm:justify-between pb-6">
      <div className="flex items-start gap-3.5 min-w-0">
        {icon && <TintedIcon icon={icon} tone={tone} size="lg" className="mt-0.5 hidden sm:inline-flex" />}
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-foreground">{title}</h1>
            {badge}
          </div>
          {description && <p className="mt-1 text-sm text-muted-foreground leading-relaxed">{description}</p>}
        </div>
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2 shrink-0">{actions}</div>}
    </div>
  )
}

export function EmptyState({
  icon: Icon,
  tone = 'indigo',
  title,
  description,
  action,
}: {
  icon: LucideIcon
  tone?: IconTone
  title: string
  description?: string
  action?: ReactNode
}) {
  return (
    <div className="relative overflow-hidden flex flex-col items-center justify-center rounded-2xl border border-dashed border-border/90 bg-card/60 px-6 py-12 text-center">
      <div className="pointer-events-none absolute -top-12 size-40 rounded-full bg-primary/10 blur-3xl" />
      <TintedIcon icon={Icon} tone={tone} size="lg" className="relative mb-3.5 shadow-sm" />
      <p className="relative text-sm font-semibold text-foreground">{title}</p>
      {description && <p className="relative mt-1.5 max-w-sm text-xs text-muted-foreground leading-relaxed">{description}</p>}
      {action && <div className="relative mt-5">{action}</div>}
    </div>
  )
}
