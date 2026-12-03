import { Switch as SwitchPrimitive } from 'radix-ui'
import type * as React from 'react'
import { cn } from '@/lib/utils'

/**
 * Accessible on/off switch (role="switch" with aria-checked, Space/Enter to toggle).
 * Pair it with a <Label htmlFor> and, when useful, aria-describedby for helper text.
 */
export function Switch({ className, ...props }: React.ComponentProps<typeof SwitchPrimitive.Root>) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      className={cn(
        'peer group/switch relative inline-flex h-5.5 w-10 shrink-0 cursor-pointer items-center rounded-full border outline-none transition-colors duration-150 motion-reduce:transition-none',
        'focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-offset-2 focus-visible:ring-offset-background',
        'disabled:cursor-not-allowed disabled:opacity-50',
        'data-[state=checked]:border-primary data-[state=checked]:bg-primary',
        'data-[state=unchecked]:border-border data-[state=unchecked]:bg-input hover:data-[state=unchecked]:bg-muted-foreground/35',
        // Enlarge the pointer hit area without changing the visual size.
        'before:absolute before:-inset-2 before:content-[""]',
        className,
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className="pointer-events-none block size-4 rounded-full bg-white shadow-sm ring-1 ring-black/10 transition-transform duration-150 motion-reduce:transition-none data-[state=checked]:translate-x-[20px] data-[state=unchecked]:translate-x-0.5"
      />
    </SwitchPrimitive.Root>
  )
}
