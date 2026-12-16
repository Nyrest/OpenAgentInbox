import type { LucideIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { TintedIcon, type IconTone } from './brand-icons'

export function PageHeader({
  title,
  description,
  icon,
  tone = 'primary',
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
    <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
      <div className="flex items-center gap-3 min-w-0 sm:flex-1 sm:basis-64">
        {icon && <TintedIcon icon={icon} tone={tone} size="md" className="hidden sm:inline-flex" />}
        <div className="flex flex-wrap items-center gap-2.5 min-w-0">
          <h1 className="text-xl font-bold text-foreground sm:text-2xl break-words">{title}</h1>
          {badge}
          {description && <p className="basis-full text-sm text-muted-foreground">{description}</p>}
        </div>
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2 max-w-full">{actions}</div>}
    </div>
  )
}

export function EmptyState({
  icon: Icon,
  tone = 'neutral',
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
    <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border/90 bg-card/70 px-6 py-14 text-center">
      <TintedIcon icon={Icon} tone={tone} size="lg" className="mb-3.5" />
      <p className="text-sm font-semibold text-foreground">{title}</p>
      {description && <p className="mt-1.5 max-w-sm text-xs text-muted-foreground leading-relaxed">{description}</p>}
      {action && <div className="mt-5">{action}</div>}
    </div>
  )
}
