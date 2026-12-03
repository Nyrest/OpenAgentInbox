import type * as React from 'react'
import { cn } from '@/lib/utils'

export function Textarea({ className, ...props }: React.ComponentProps<'textarea'>) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        'flex min-h-20 w-full rounded-lg border border-input bg-background/90 px-3 py-2 text-sm shadow-2xs transition-all duration-150 placeholder:text-muted-foreground/75 hover:border-primary/35 focus-visible:outline-none focus-visible:border-primary/70 focus-visible:ring-3 focus-visible:ring-primary/18 disabled:cursor-not-allowed disabled:opacity-60 disabled:bg-muted/50',
        className,
      )}
      {...props}
    />
  )
}
