import AiStudioGoogle from '@thesvg/react/ai-studio-google'
import AwsAmazonSimpleEmailService from '@thesvg/react/aws-amazon-simple-email-service'
import Cloudflare from '@thesvg/react/cloudflare'
import Cohere from '@thesvg/react/cohere'
import JinaAi from '@thesvg/react/jina-ai'
import Openai from '@thesvg/react/openai'
import Openrouter from '@thesvg/react/openrouter'
import Resend from '@thesvg/react/resend'
import Vercel from '@thesvg/react/vercel'
import WorkersaiCloudflare from '@thesvg/react/workersai-cloudflare'
import {
  Cpu,
  Download,
  Inbox,
  Send,
  Sparkles,
  type LucideIcon,
} from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { cn } from '@/lib/utils'

/**
 * Icon tones carry meaning, not decoration:
 * primary = product/feature areas, neutral = supporting sections, info = inbound/docs/integration,
 * success/warning/danger = state.
 */
export type IconTone = 'primary' | 'neutral' | 'info' | 'success' | 'warning' | 'danger'

const TONE_CLASSES: Record<IconTone, string> = {
  primary: 'bg-accent text-accent-foreground ring-1 ring-inset ring-primary/15',
  neutral: 'bg-muted text-muted-foreground ring-1 ring-inset ring-border',
  info: 'bg-info-soft text-info-soft-foreground ring-1 ring-inset ring-info-border/70',
  success: 'bg-success-soft text-success-soft-foreground ring-1 ring-inset ring-success-border/70',
  warning: 'bg-warning-soft text-warning-soft-foreground ring-1 ring-inset ring-warning-border/70',
  danger: 'bg-destructive-soft text-destructive-soft-foreground ring-1 ring-inset ring-destructive-border/70',
}

export function BrandLogo({ size = 'md' }: { size?: 'sm' | 'md' | 'lg' }) {
  const dims = size === 'sm' ? 'size-7 rounded-lg' : size === 'lg' ? 'size-12 rounded-2xl' : 'size-8.5 rounded-xl'
  const svgSize = size === 'sm' ? 'size-4.5' : size === 'lg' ? 'size-7' : 'size-5'

  return (
    <div
      className={cn(
        'relative flex items-center justify-center shrink-0 bg-primary text-primary-foreground',
        dims,
      )}
    >
      <svg viewBox="0 0 24 24" fill="none" className={svgSize} aria-hidden="true">
        <path
          d="M12 3.1Q12.35 6.85 16.1 7.2Q12.35 7.55 12 11.3Q11.65 7.55 7.9 7.2Q11.65 6.85 12 3.1Z"
          fill="currentColor"
        />
        <path
          d="M5 11.75H7.4C8.9 11.75 9.6 15.25 12 15.25C14.4 15.25 15.1 11.75 16.6 11.75H19A1.5 1.5 0 0 1 20.5 13.25V17A3.25 3.25 0 0 1 17.25 20.25H6.75A3.25 3.25 0 0 1 3.5 17V13.25A1.5 1.5 0 0 1 5 11.75Z"
          fill="currentColor"
        />
      </svg>
    </div>
  )
}

export function TintedIcon({
  icon: Icon,
  tone = 'primary',
  size = 'md',
  className,
}: {
  icon: LucideIcon
  tone?: IconTone
  size?: 'sm' | 'md' | 'lg'
  className?: string
}) {
  const box = size === 'sm' ? 'size-7 rounded-lg' : size === 'lg' ? 'size-11 rounded-2xl' : 'size-9 rounded-xl'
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
    case 'cloudflare-workers-ai':
      return <WorkersaiCloudflare aria-hidden="true" className={glyph} variant="mono" />
    case 'google-ai-studio':
      return <AiStudioGoogle aria-hidden="true" className={glyph} variant="mono" />
    case 'openrouter':
      return <Openrouter aria-hidden="true" className={glyph} variant="mono" />
    case 'vercel-ai-gateway':
      return <Vercel aria-hidden="true" className={glyph} variant="mono" />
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
    case 'openai':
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
  const box = size === 'sm' ? 'size-7 rounded-lg' : size === 'lg' ? 'size-11 rounded-2xl' : 'size-9 rounded-xl'
  const glyph = size === 'sm' ? 'size-3.5' : size === 'lg' ? 'size-5' : 'size-4.5'
  const mark = renderProviderMark(driver, glyph)
  // Vendor marks keep their own brand colors on crisp flat tiles.
  const tile = cn(
    'inline-flex shrink-0 items-center justify-center bg-card text-foreground ring-1 ring-inset ring-border',
    box,
  )

  if (mark) return <div className={tile}>{mark}</div>

  const Glyph =
    driver === 'smtp' ? Send : driver === 'imap' ? Inbox : driver === 'pop3' ? Download : driver === 'embedding' ? Sparkles : Cpu
  return (
    <div className={cn(tile, 'text-muted-foreground')}>
      <Glyph className={glyph} />
    </div>
  )
}

export function StatusPulse({
  tone,
  label,
}: {
  tone: 'healthy' | 'warning' | 'error' | 'neutral'
  label: ReactNode
}) {
  const styles = {
    healthy: { pill: 'bg-success-soft text-success-soft-foreground border-success-border', dot: 'bg-success', ping: 'bg-success' },
    warning: { pill: 'bg-warning-soft text-warning-soft-foreground border-warning-border', dot: 'bg-warning', ping: '' },
    error: {
      pill: 'bg-destructive-soft text-destructive-soft-foreground border-destructive-border',
      dot: 'bg-destructive',
      ping: '',
    },
    neutral: { pill: 'bg-muted text-muted-foreground border-border', dot: 'bg-muted-foreground/60', ping: '' },
  }[tone]

  return (
    <span className={cn('inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-2xs font-medium whitespace-nowrap', styles.pill)}>
      <span className="relative flex size-1.5 shrink-0" aria-hidden="true">
        {styles.ping && (
          <span className={cn('absolute inline-flex h-full w-full animate-ping rounded-full opacity-50', styles.ping)} />
        )}
        <span className={cn('relative inline-flex size-1.5 rounded-full', styles.dot)} />
      </span>
      <span>{label}</span>
    </span>
  )
}

const AVATAR_TONES = [
  'bg-accent text-accent-foreground',
  'bg-info-soft text-info-soft-foreground',
  'bg-success-soft text-success-soft-foreground',
  'bg-warning-soft text-warning-soft-foreground',
  'bg-secondary text-secondary-foreground',
]

export function LetterAvatar({ text, size = 'sm', imageSrc }: { text: string; size?: 'xs' | 'sm' | 'md'; imageSrc?: string | null }) {
  const clean = text.trim() || '?'
  let hash = 0
  for (let i = 0; i < clean.length; i++) hash = (hash * 31 + clean.charCodeAt(i)) >>> 0
  const tone = AVATAR_TONES[hash % AVATAR_TONES.length]!
  const letter = String.fromCodePoint(clean.codePointAt(0)!).toUpperCase()
  const dims = size === 'xs' ? 'size-6 text-2xs' : size === 'md' ? 'size-9 text-sm' : 'size-8 text-xs'
  return (
    <div
      aria-hidden="true"
      className={cn(
        'relative inline-flex items-center justify-center overflow-hidden rounded-full font-semibold shrink-0 ring-1 ring-inset ring-black/5 dark:ring-white/10',
        tone,
        dims,
      )}
    >
      {letter}
      {imageSrc && <AvatarImage key={imageSrc} src={imageSrc} />}
    </div>
  )
}

function AvatarImage({ src }: { src: string }) {
  const [failed, setFailed] = useState(false)
  if (failed) return null
  return <img alt="" src={src} className="absolute inset-0 size-full bg-background object-cover" onError={() => setFailed(true)} />
}
