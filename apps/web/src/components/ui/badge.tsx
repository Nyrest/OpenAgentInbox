import { cva, type VariantProps } from 'class-variance-authority'
import type * as React from 'react'
import { cn } from '@/lib/utils'

const badgeVariants = cva(
  'inline-flex items-center justify-center rounded-full border px-2.5 py-0.5 text-[11px] font-medium w-fit whitespace-nowrap shrink-0 gap-1 transition-colors',
  {
    variants: {
      variant: {
        default: 'border-transparent bg-primary/14 text-primary dark:bg-primary/22 dark:text-indigo-200',
        secondary: 'border-border/70 bg-secondary text-secondary-foreground',
        destructive: 'border-rose-500/30 bg-rose-500/12 text-rose-700 dark:border-rose-400/35 dark:bg-rose-500/20 dark:text-rose-200',
        success: 'border-emerald-500/30 bg-emerald-500/12 text-emerald-700 dark:border-emerald-400/35 dark:bg-emerald-500/20 dark:text-emerald-200',
        warning: 'border-amber-500/30 bg-amber-500/14 text-amber-800 dark:border-amber-400/35 dark:bg-amber-500/20 dark:text-amber-200',
        info: 'border-cyan-500/30 bg-cyan-500/12 text-cyan-700 dark:border-cyan-400/35 dark:bg-cyan-500/20 dark:text-cyan-200',
        violet: 'border-violet-500/30 bg-violet-500/12 text-violet-700 dark:border-violet-400/35 dark:bg-violet-500/20 dark:text-violet-200',
        outline: 'text-foreground/85 border-border bg-card/60',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
)

export function Badge({
  className,
  variant,
  ...props
}: React.ComponentProps<'span'> & VariantProps<typeof badgeVariants>) {
  return <span data-slot="badge" className={cn(badgeVariants({ variant }), className)} {...props} />
}

export { badgeVariants }
