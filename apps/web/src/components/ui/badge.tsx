import { cva, type VariantProps } from 'class-variance-authority'
import type * as React from 'react'
import { cn } from '@/lib/utils'

const badgeVariants = cva(
  'inline-flex items-center justify-center rounded-full border px-2.5 py-0.5 text-2xs font-medium w-fit whitespace-nowrap shrink-0 gap-1 transition-colors [&_svg:not([class*="size-"])]:size-3',
  {
    variants: {
      variant: {
        default: 'border-transparent bg-accent text-accent-foreground',
        secondary: 'border-transparent bg-secondary text-secondary-foreground',
        outline: 'border-border bg-card/60 text-muted-foreground',
        success: 'border-success-border bg-success-soft text-success-soft-foreground',
        warning: 'border-warning-border bg-warning-soft text-warning-soft-foreground',
        info: 'border-info-border bg-info-soft text-info-soft-foreground',
        destructive: 'border-destructive-border bg-destructive-soft text-destructive-soft-foreground',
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
