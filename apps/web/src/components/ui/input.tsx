import type * as React from 'react'
import { cn } from '@/lib/utils'

export function Input({ className, type, ...props }: React.ComponentProps<'input'>) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        'flex h-9 w-full min-w-0 rounded-lg border border-input bg-background/90 px-3 py-1.5 text-sm shadow-2xs transition-all duration-150 placeholder:text-muted-foreground/75 hover:border-primary/35 focus-visible:outline-none focus-visible:border-primary/70 focus-visible:ring-3 focus-visible:ring-primary/18 disabled:cursor-not-allowed disabled:opacity-60 disabled:bg-muted/50',
        className,
      )}
      {...props}
    />
  )
}
