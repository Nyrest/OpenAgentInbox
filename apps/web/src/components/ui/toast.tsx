import { CheckCircle2, AlertCircle, X } from 'lucide-react'
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'
import { Button } from './button'

type ToastTone = 'default' | 'success' | 'error'
type ToastItem = { id: number; message: string; tone: ToastTone }

const ToastContext = createContext<{ notify: (message: string, tone?: ToastTone) => void } | null>(null)

export function ToastProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation()
  const [items, setItems] = useState<ToastItem[]>([])

  const notify = useCallback((message: string, tone: ToastTone = 'default') => {
    const id = Date.now() + Math.floor(Math.random() * 1000)
    setItems((prev) => [...prev.filter(item => item.message !== message || item.tone !== tone).slice(-3), { id, message, tone }])
    setTimeout(() => {
      setItems((prev) => prev.filter((item) => item.id !== id))
    }, 4200)
  }, [])

  const dismiss = useCallback((id: number) => {
    setItems((prev) => prev.filter((item) => item.id !== id))
  }, [])

  const value = useMemo(() => ({ notify }), [notify])

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="fixed right-4 bottom-4 z-50 flex max-w-sm flex-col gap-2 pointer-events-none" aria-live="polite">
        {items.map((item) => (
          <div
            key={item.id}
            className={cn(
              'pointer-events-auto flex items-center gap-2.5 rounded-2xl border border-border/80 bg-popover px-4 py-3 text-popover-foreground popover-elevated',
              item.tone === 'error' && 'border-destructive-border',
              item.tone === 'success' && 'border-success-border',
            )}
          >
            {item.tone === 'success' ? (
              <CheckCircle2 className="size-4 shrink-0 text-success" />
            ) : item.tone === 'error' ? (
              <AlertCircle className="size-4 shrink-0 text-destructive" />
            ) : null}
            <span className="flex-1 text-xs leading-snug">{item.message}</span>
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() => dismiss(item.id)}
              aria-label={t('common.close')}
            >
              <X className="size-3.5" />
            </Button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  )
}

export function useToast() {
  const ctx = useContext(ToastContext)
  if (!ctx) throw new Error('useToast must be used within ToastProvider')
  return ctx
}
