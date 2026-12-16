import { X } from 'lucide-react'
import { Dialog as DialogPrimitive } from 'radix-ui'
import { useRef, type ComponentProps, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'
import { Button } from './button'

export const Dialog = DialogPrimitive.Root
export const DialogTrigger = DialogPrimitive.Trigger
export const DialogPortal = DialogPrimitive.Portal
export const DialogClose = DialogPrimitive.Close

export function DialogDismissButton() {
  const { t } = useTranslation()
  return (
    <DialogClose asChild>
      <Button variant="ghost" size="icon-sm" className="absolute top-3.5 right-3.5 z-10 rounded-full" aria-label={t('common.close')}>
        <X aria-hidden="true" />
      </Button>
    </DialogClose>
  )
}

export function DialogOverlay({ className, ...props }: ComponentProps<typeof DialogPrimitive.Overlay>) {
  return (
    <DialogPrimitive.Overlay
      data-slot="dialog-overlay"
      className={cn(
        'fixed inset-0 z-50 bg-black/55 backdrop-blur-sm data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0',
        className,
      )}
      {...props}
    />
  )
}

export function DialogContent({
  className,
  children,
  padded = true,
  fallbackFocusRef,
  onOpenAutoFocus,
  onCloseAutoFocus,
  ...props
}: ComponentProps<typeof DialogPrimitive.Content> & {
  padded?: boolean
  fallbackFocusRef?: RefObject<HTMLElement | null>
}) {
  const opener = useRef<HTMLElement | null>(null)
  return (
    <DialogPortal>
      <DialogOverlay />
      <DialogPrimitive.Content
        data-slot="dialog-content"
        onOpenAutoFocus={event => {
          // Search-driven dialogs often have no Radix DialogTrigger.
          opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
          onOpenAutoFocus?.(event)
        }}
        onCloseAutoFocus={event => {
          onCloseAutoFocus?.(event)
          if (event.defaultPrevented) return
          // A drawer can unmount its trigger before the new dialog closes.
          const target = [opener.current, fallbackFocusRef?.current].find(element =>
            element?.isConnected && element !== document.body && !element.closest('[inert]') && element.getClientRects().length,
          )
          if (!target) return
          event.preventDefault()
          target.focus({ preventScroll: true })
        }}
        className={cn(
          'fixed top-1/2 left-1/2 z-50 flex flex-col w-[calc(100%-2rem)] max-w-lg max-h-[90vh] overflow-hidden -translate-x-1/2 -translate-y-1/2 rounded-3xl border border-border/80 bg-card dialog-elevated animate-modal-spring',
          padded ? 'p-6 gap-4 overflow-y-auto' : 'p-0 gap-0',
          className,
        )}
        {...props}
      >
        {children}
        <DialogDismissButton />
      </DialogPrimitive.Content>
    </DialogPortal>
  )
}

export function DialogHeader({
  className,
  icon,
  children,
  ...props
}: ComponentProps<'div'> & { icon?: React.ReactNode }) {
  return (
    <div data-slot="dialog-header" className={cn('flex items-start gap-3.5 pr-8 text-left', className)} {...props}>
      {icon && <div className="shrink-0 mt-0.5">{icon}</div>}
      <div className="flex flex-col gap-1 min-w-0 flex-1">{children}</div>
    </div>
  )
}

export function DialogBody({ className, ...props }: ComponentProps<'div'>) {
  return <div data-slot="dialog-body" className={cn('flex-1 overflow-y-auto px-6 py-5 space-y-4', className)} {...props} />
}

export function DialogFooter({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn('flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-2', className)}
      {...props}
    />
  )
}

export function DialogTitle({ className, ...props }: ComponentProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn('text-base font-semibold leading-snug text-foreground', className)}
      {...props}
    />
  )
}

export function DialogDescription({ className, ...props }: ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn('text-muted-foreground text-xs leading-relaxed', className)}
      {...props}
    />
  )
}
