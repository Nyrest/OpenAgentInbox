import { Check, Copy } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'
import { Button } from './ui/button'

export function CopyButton({
  value,
  label,
  size = 'sm',
  variant = 'outline',
  onCode = false,
  className,
}: {
  value: string
  label?: string
  size?: 'sm' | 'icon-sm' | 'default'
  variant?: 'outline' | 'ghost' | 'secondary'
  /** Set when the button sits on a dark `.code-surface` panel. */
  onCode?: boolean
  className?: string
}) {
  const { t } = useTranslation()
  const [copied, setCopied] = useState(false)

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(value)
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    } catch {
      // Clipboard API may be blocked in non-secure test contexts.
    }
  }

  const text = copied ? t('common.copied') : (label ?? t('common.copy'))

  return (
    <Button
      variant={onCode ? 'ghost' : variant}
      size={size}
      onClick={handleCopy}
      aria-label={size === 'icon-sm' ? text : undefined}
      className={cn(
        onCode && 'border border-code-border text-code-foreground hover:bg-code-foreground/10 hover:text-code-foreground',
        className,
      )}
    >
      {copied ? (
        <Check className={cn('size-3.5', onCode ? 'text-code-accent' : 'text-success')} />
      ) : (
        <Copy className="size-3.5" />
      )}
      {size !== 'icon-sm' && <span>{text}</span>}
      <span className="sr-only" aria-live="polite">
        {copied ? t('common.copied') : ''}
      </span>
    </Button>
  )
}
