import AwsAmazonSimpleEmailService from '@thesvg/react/aws-amazon-simple-email-service'
import Cloudflare from '@thesvg/react/cloudflare'
import Cohere from '@thesvg/react/cohere'
import JinaAi from '@thesvg/react/jina-ai'
import Openai from '@thesvg/react/openai'
import Resend from '@thesvg/react/resend'
import {
  Cpu,
  Download,
  Inbox,
  Send,
  Sparkles,
  type LucideIcon,
} from 'lucide-react'
import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

export type IconTone = 'indigo' | 'cyan' | 'emerald' | 'amber' | 'rose' | 'violet' | 'orange' | 'slate'

const TONE_CLASSES: Record<IconTone, string> = {
  indigo:
    'bg-indigo-500/12 text-indigo-600 ring-1 ring-inset ring-indigo-500/20 dark:bg-indigo-500/18 dark:text-indigo-300 dark:ring-indigo-400/25',
  cyan:
    'bg-cyan-500/12 text-cyan-700 ring-1 ring-inset ring-cyan-500/20 dark:bg-cyan-500/18 dark:text-cyan-300 dark:ring-cyan-400/25',
  emerald:
    'bg-emerald-500/12 text-emerald-700 ring-1 ring-inset ring-emerald-500/20 dark:bg-emerald-500/18 dark:text-emerald-300 dark:ring-emerald-400/25',
  amber:
    'bg-amber-500/14 text-amber-700 ring-1 ring-inset ring-amber-500/25 dark:bg-amber-500/18 dark:text-amber-300 dark:ring-amber-400/25',
  rose:
    'bg-rose-500/12 text-rose-700 ring-1 ring-inset ring-rose-500/20 dark:bg-rose-500/18 dark:text-rose-300 dark:ring-rose-400/25',
  violet:
    'bg-violet-500/12 text-violet-700 ring-1 ring-inset ring-violet-500/20 dark:bg-violet-500/18 dark:text-violet-300 dark:ring-violet-400/25',
  orange:
    'bg-orange-500/14 text-orange-700 ring-1 ring-inset ring-orange-500/25 dark:bg-orange-500/18 dark:text-orange-300 dark:ring-orange-400/25',
  slate:
    'bg-muted text-muted-foreground ring-1 ring-inset ring-border',
}

export function BrandLogo({ size = 'md' }: { size?: 'sm' | 'md' | 'lg' }) {
  const dims = size === 'sm' ? 'size-7 rounded-lg' : size === 'lg' ? 'size-11 rounded-xl' : 'size-8 rounded-lg'
  const svgSize = size === 'sm' ? 'size-4' : size === 'lg' ? 'size-6' : 'size-4.5'

  return (
    <div
      className={cn(
        'relative flex items-center justify-center shrink-0 text-white shadow-sm',
        'bg-gradient-to-br from-indigo-500 via-violet-500 to-cyan-500 ring-1 ring-inset ring-white/25',
        dims,
      )}
    >
      <svg viewBox="0 0 24 24" fill="none" className={svgSize} aria-hidden="true">
        <rect x="2.75" y="4.75" width="18.5" height="14.5" rx="3.25" stroke="currentColor" strokeWidth="1.9" />
        <path d="M4.5 7.5L11.2 12.2a1.4 1.4 0 0 0 1.6 0l6.7-4.7" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
        <circle cx="18.25" cy="6.25" r="2.25" fill="#fde047" />
      </svg>
    </div>
  )
}

export function TintedIcon({
  icon: Icon,
  tone = 'indigo',
  size = 'md',
  className,
}: {
  icon: LucideIcon
  tone?: IconTone
  size?: 'sm' | 'md' | 'lg'
  className?: string
}) {
  const box = size === 'sm' ? 'size-7 rounded-md' : size === 'lg' ? 'size-11 rounded-xl' : 'size-9 rounded-lg'
  const iconCls = size === 'sm' ? 'size-3.5' : size === 'lg' ? 'size-5' : 'size-4'
  return (
    <div className={cn('inline-flex items-center justify-center shrink-0', box, TONE_CLASSES[tone], className)}>
      <Icon className={iconCls} />
    </div>
  )
}

function renderProviderMark(driver: string, glyph: string) {
  switch (driver) {
    case 'cloudflare':
      return <Cloudflare aria-hidden="true" className={glyph} variant="default" />
    case 'resend':
      return (
        <>
          <Resend aria-hidden="true" className={cn(glyph, 'dark:hidden')} variant="light" />
          <Resend aria-hidden="true" className={cn(glyph, 'hidden dark:block')} variant="dark" />
        </>
      )
    case 'ses':
      return <AwsAmazonSimpleEmailService aria-hidden="true" className={glyph} variant="default" />
    case 'cohere':
    case 'cohere-compatible':
      return <Cohere aria-hidden="true" className={glyph} variant="default" />
    case 'jina':
      return <JinaAi aria-hidden="true" className={glyph} variant="default" />
    case 'openai-compatible':
      return (
        <>
          <Openai aria-hidden="true" className={cn(glyph, 'dark:hidden')} variant="light" />
          <Openai aria-hidden="true" className={cn(glyph, 'hidden dark:block')} variant="dark" />
        </>
      )
    default:
      return null
  }
}

export function ProviderMark({ driver, className }: { driver: string; className?: string }) {
  return renderProviderMark(driver, cn('size-3.5 shrink-0', className))
}

export function ProviderBrandIcon({
  driver,
  size = 'md',
}: {
  driver: string
  size?: 'sm' | 'md' | 'lg'
}) {
  const box = size === 'sm' ? 'size-7 rounded-md' : size === 'lg' ? 'size-10 rounded-xl' : 'size-9 rounded-lg'
  const glyph = size === 'sm' ? 'size-3.5' : size === 'lg' ? 'size-5' : 'size-4.5'
  const mark = renderProviderMark(driver, glyph)

  if (mark) {
    return (
      <div className={cn('inline-flex shrink-0 items-center justify-center bg-white text-neutral-900 ring-1 ring-inset ring-border dark:bg-neutral-900 dark:text-neutral-50', box)}>
        {mark}
      </div>
    )
  }

  switch (driver) {
    case 'smtp':
      return (
        <div className={cn('inline-flex items-center justify-center shrink-0', box, TONE_CLASSES.indigo)}>
          <Send className={glyph} />
        </div>
      )
    case 'imap':
      return (
        <div className={cn('inline-flex items-center justify-center shrink-0', box, TONE_CLASSES.emerald)}>
          <Inbox className={glyph} />
        </div>
      )
    case 'pop3':
      return (
        <div className={cn('inline-flex items-center justify-center shrink-0', box, TONE_CLASSES.violet)}>
          <Download className={glyph} />
        </div>
      )
    case 'embedding':
      return (
        <div className={cn('inline-flex items-center justify-center shrink-0', box, TONE_CLASSES.cyan)}>
          <Sparkles className={glyph} />
        </div>
      )
    default:
      return (
        <div className={cn('inline-flex items-center justify-center shrink-0', box, TONE_CLASSES.rose)}>
          <Cpu className={glyph} />
        </div>
      )
  }
}

export function StatusPulse({
  tone,
  label,
}: {
  tone: 'healthy' | 'warning' | 'error' | 'neutral'
  label: ReactNode
}) {
  const styles = {
    healthy: {
      pill: 'bg-emerald-500/12 text-emerald-700 border-emerald-500/25 dark:bg-emerald-500/18 dark:text-emerald-300 dark:border-emerald-400/30',
      dot: 'bg-emerald-500',
      ping: 'bg-emerald-400',
    },
    warning: {
      pill: 'bg-amber-500/12 text-amber-800 border-amber-500/30 dark:bg-amber-500/18 dark:text-amber-200 dark:border-amber-400/30',
      dot: 'bg-amber-500',
      ping: 'bg-amber-400',
    },
    error: {
      pill: 'bg-rose-500/12 text-rose-700 border-rose-500/30 dark:bg-rose-500/20 dark:text-rose-200 dark:border-rose-400/30',
      dot: 'bg-rose-500',
      ping: 'bg-rose-400',
    },
    neutral: {
      pill: 'bg-muted text-muted-foreground border-border',
      dot: 'bg-muted-foreground/60',
      ping: '',
    },
  }[tone]

  return (
    <span className={cn('inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium whitespace-nowrap', styles.pill)}>
      <span className="relative flex size-1.5 shrink-0">
        {styles.ping && (
          <span className={cn('absolute inline-flex h-full w-full animate-ping rounded-full opacity-60', styles.ping)} />
        )}
        <span className={cn('relative inline-flex size-1.5 rounded-full', styles.dot)} />
      </span>
      <span>{label}</span>
    </span>
  )
}

const AVATAR_GRADIENTS = [
  'from-indigo-500 to-violet-500',
  'from-cyan-500 to-blue-500',
  'from-emerald-500 to-teal-500',
  'from-amber-500 to-orange-500',
  'from-rose-500 to-pink-500',
  'from-fuchsia-500 to-purple-500',
]

export function LetterAvatar({ text, size = 'sm' }: { text: string; size?: 'xs' | 'sm' | 'md' }) {
  const clean = text.trim() || '?'
  let hash = 0
  for (let i = 0; i < clean.length; i++) hash = (hash * 31 + clean.charCodeAt(i)) >>> 0
  const grad = AVATAR_GRADIENTS[hash % AVATAR_GRADIENTS.length]!
  const letter = clean[0]!.toUpperCase()
  const dims = size === 'xs' ? 'size-6 text-[11px]' : size === 'md' ? 'size-9 text-sm' : 'size-8 text-xs'
  return (
    <div
      className={cn(
        'inline-flex items-center justify-center rounded-full bg-gradient-to-br font-semibold text-white shrink-0 shadow-2xs ring-1 ring-inset ring-white/20',
        grad,
        dims,
      )}
    >
      {letter}
    </div>
  )
}
