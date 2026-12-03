import { Check, Copy } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from './ui/button'

export function CopyButton({
  value,
  label,
  size = 'sm',
  variant = 'outline',
  className,
}: {
  value: string
  label?: string
  size?: 'sm' | 'icon-sm' | 'default'
  variant?: 'outline' | 'ghost' | 'secondary'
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

  return (
    <Button variant={variant} size={size} onClick={handleCopy} className={className}>
      {copied ? <Check className="size-3.5 text-emerald-600 dark:text-emerald-400" /> : <Copy className="size-3.5" />}
      {size !== 'icon-sm' && <span>{copied ? t('common.copied') : (label ?? t('common.copy'))}</span>}
    </Button>
  )
}
