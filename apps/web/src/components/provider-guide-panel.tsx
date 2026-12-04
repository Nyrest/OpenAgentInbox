import {
  Check,
  CheckCircle2,
  ChevronDown,
  Download,
  ExternalLink,
  HelpCircle,
  Sparkles,
  Wrench,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ProviderBrandIcon } from './brand-icons'
import { CopyButton } from './copy-button'
import { Badge } from './ui/badge'
import { Button } from './ui/button'
import { Card } from './ui/card'
import { cn } from '@/lib/utils'
import { VERIFIED_VENDOR_LINKS, type GuideKey } from '@/lib/vendor-guides'
import sesInboundTemplateUrl from '../../../../integrations/aws-ses-inbound/template.yaml?url'

function driverForGuide(guideKey: GuideKey): string {
  switch (guideKey) {
    case 'cloudflareInbound':
    case 'cloudflareOutbound':
      return 'cloudflare'
    case 'resendInbound':
    case 'resendOutbound':
      return 'resend'
    case 'sesInbound':
    case 'sesOutbound':
      return 'ses'
    case 'imap':
      return 'imap'
    case 'pop3':
      return 'pop3'
    case 'smtp':
      return 'smtp'
    case 'aiEmbedding':
      return 'embedding'
    case 'aiReranker':
      return 'cohere'
  }
}

function directionBadgeKey(guideKey: GuideKey): 'providers.inboundTab' | 'providers.outboundTab' | null {
  if (
    guideKey === 'cloudflareInbound' ||
    guideKey === 'resendInbound' ||
    guideKey === 'sesInbound' ||
    guideKey === 'imap' ||
    guideKey === 'pop3'
  ) {
    return 'providers.inboundTab'
  }
  if (
    guideKey === 'cloudflareOutbound' ||
    guideKey === 'resendOutbound' ||
    guideKey === 'sesOutbound' ||
    guideKey === 'smtp'
  ) {
    return 'providers.outboundTab'
  }
  return null
}

function driverLabelKey(
  guideKey: GuideKey,
):
  | 'providers.drivers.cloudflare'
  | 'providers.drivers.resend'
  | 'providers.drivers.ses'
  | 'providers.drivers.imap'
  | 'providers.drivers.pop3'
  | 'providers.drivers.smtp'
  | 'settings.embeddingTitle'
  | 'settings.rerankerTitle' {
  switch (guideKey) {
    case 'cloudflareInbound':
    case 'cloudflareOutbound':
      return 'providers.drivers.cloudflare'
    case 'resendInbound':
    case 'resendOutbound':
      return 'providers.drivers.resend'
    case 'sesInbound':
    case 'sesOutbound':
      return 'providers.drivers.ses'
    case 'imap':
      return 'providers.drivers.imap'
    case 'pop3':
      return 'providers.drivers.pop3'
    case 'smtp':
      return 'providers.drivers.smtp'
    case 'aiEmbedding':
      return 'settings.embeddingTitle'
    case 'aiReranker':
      return 'settings.rerankerTitle'
  }
}

export function ProviderGuidePanel({
  guideKey,
  copyableValues,
  variant = 'card',
}: {
  guideKey: GuideKey
  copyableValues?: { label: string; value: string }[]
  variant?: 'card' | 'drawer'
}) {
  const { t } = useTranslation()
  const links = VERIFIED_VENDOR_LINKS[guideKey]
  const steps = t(`setup.guide.${guideKey}.steps`, { returnObjects: true }) as readonly string[]
  const stepList = Array.isArray(steps) ? steps : []

  const [completed, setCompleted] = useState<Record<number, boolean>>({})
  const [troubleshootOpen, setTroubleshootOpen] = useState(false)

  useEffect(() => {
    setCompleted({})
    setTroubleshootOpen(false)
  }, [guideKey])

  const completedCount = stepList.reduce((acc, _s, idx) => acc + (completed[idx] ? 1 : 0), 0)
  const dirKey = directionBadgeKey(guideKey)
  const hasLinks = Boolean(links.dashboardUrl || links.docsUrl)

  const headerSection = (
    <div
      className={cn(
        'border-b border-border/70 space-y-3.5',
        variant === 'drawer'
          ? 'sticky top-0 z-10 bg-card/95 backdrop-blur-md px-4 sm:px-6 pt-5 pb-4'
          : 'px-4 sm:px-6 pt-5 pb-4',
      )}
    >
      <div className={cn('flex items-start gap-3.5', variant === 'drawer' && 'pr-9')}>
        <ProviderBrandIcon driver={driverForGuide(guideKey)} size="md" />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold leading-snug text-foreground">{t(driverLabelKey(guideKey))}</h3>
            {dirKey && <Badge variant="secondary">{t(dirKey)}</Badge>}
          </div>
          <p className="text-xs text-muted-foreground leading-relaxed">{t(`setup.guide.${guideKey}.summary`)}</p>
        </div>
      </div>

      {hasLinks && (
        <div className="flex flex-wrap items-center gap-2">
          {links.dashboardUrl && (
            <Button variant="outline" size="sm" asChild>
              <a href={links.dashboardUrl} target="_blank" rel="noreferrer">
                <span>{t('common.openDashboard')}</span>
                <ExternalLink className="size-3.5 opacity-70" />
              </a>
            </Button>
          )}
          {links.docsUrl && (
            <Button variant="ghost" size="sm" asChild>
              <a href={links.docsUrl} target="_blank" rel="noreferrer">
                <span>{t('common.viewDocs')}</span>
                <ExternalLink className="size-3.5 opacity-70" />
              </a>
            </Button>
          )}
        </div>
      )}
      {guideKey === 'sesInbound' && (
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" asChild>
            <a href="https://console.aws.amazon.com/cloudformation/home" target="_blank" rel="noreferrer">
              <span>AWS CloudFormation</span>
              <ExternalLink className="size-3.5 opacity-70" />
            </a>
          </Button>
          <Button variant="outline" size="sm" asChild>
            <a href={sesInboundTemplateUrl} download="openagentinbox-ses-inbound.yaml">
              <Download className="size-3.5" />
              <span>{t('inbox.downloadAttachment')}</span>
            </a>
          </Button>
        </div>
      )}
    </div>
  )

  const bodySection = (
    <div className={cn('space-y-5', variant === 'drawer' ? 'flex-1 overflow-y-auto px-4 sm:px-6 py-5' : 'px-4 sm:px-6 py-5')}>
      {/* Prerequisites */}
      <div className="rounded-xl border border-info-border/80 bg-info-soft/65 px-4 py-3 space-y-1">
        <p className="text-xs font-semibold text-info-soft-foreground flex items-center gap-1.5">
          <Sparkles className="size-3.5 shrink-0" />
          <span>{t('setup.guide.prerequisites')}</span>
        </p>
        <p className="text-xs text-foreground/85 leading-relaxed">{t(`setup.guide.${guideKey}.prereq`)}</p>
      </div>

      {/* Interactive Step Timeline */}
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <p className="eyebrow">{t('setup.guide.externalSteps')}</p>
          {stepList.length > 0 && (
            <Badge variant={completedCount === stepList.length ? 'success' : 'secondary'} className="tabular-nums">
              {completedCount} / {stepList.length}
            </Badge>
          )}
        </div>

        <ol className="relative space-y-2">
          {stepList.map((step, index) => {
            const done = Boolean(completed[index])
            const isLast = index === stepList.length - 1
            return (
              <li key={index} className="relative">
                {!isLast && (
                  <span
                    aria-hidden="true"
                    className={cn(
                      'absolute left-[18px] top-8 bottom-[-10px] w-px transition-colors',
                      done ? 'bg-success/50' : 'bg-border/80',
                    )}
                  />
                )}
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={done}
                  onClick={() => setCompleted((prev) => ({ ...prev, [index]: !prev[index] }))}
                  className={cn(
                    'w-full flex items-start gap-3 rounded-xl border px-3 py-2.5 text-left transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                    done
                      ? 'border-success-border/70 bg-success-soft/35'
                      : 'border-border/75 bg-card hover:bg-muted/50',
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      'mt-0.5 inline-flex size-5.5 shrink-0 items-center justify-center rounded-full text-2xs font-semibold transition-colors',
                      done
                        ? 'bg-success text-success-foreground'
                        : 'bg-accent text-accent-foreground',
                    )}
                  >
                    {done ? <Check className="size-3 stroke-[2.75]" /> : index + 1}
                  </span>
                  <span
                    className={cn(
                      'flex-1 min-w-0 break-words text-[13px] leading-relaxed transition-colors',
                      done ? 'text-muted-foreground line-through decoration-muted-foreground/50' : 'text-foreground/90',
                    )}
                  >
                    {step}
                  </span>
                </button>
              </li>
            )
          })}
        </ol>
      </div>

      {/* Copyable Configuration Values */}
      {copyableValues && copyableValues.length > 0 && (
        <div className="space-y-2.5">
          <p className="eyebrow">{t('setup.guide.copyableValues')}</p>
          <div className="space-y-2">
            {copyableValues.map((item) => (
              <div key={item.label} className="rounded-xl border code-surface px-3.5 py-3 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-2xs font-medium text-code-muted">{item.label}</span>
                  <CopyButton value={item.value} size="icon-sm" onCode className="border-0 shrink-0" />
                </div>
                <code className="block font-mono text-xs break-all text-code-accent">{item.value}</code>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Automation & Verification Notes */}
      <div className="grid gap-2.5">
        <div className="rounded-xl border border-border/80 bg-muted/30 px-4 py-3 space-y-1">
          <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
            <Wrench className="size-3.5 text-primary shrink-0" />
            <span>{t('setup.guide.whatWeHandle')}</span>
          </div>
          <p className="text-xs text-muted-foreground leading-relaxed">{t(`setup.guide.${guideKey}.automated`)}</p>
        </div>

        <div className="rounded-xl border border-border/80 bg-muted/30 px-4 py-3 space-y-1">
          <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
            <CheckCircle2 className="size-3.5 text-success shrink-0" />
            <span>{t('setup.guide.verifyStep')}</span>
          </div>
          <p className="text-xs text-muted-foreground leading-relaxed">{t(`setup.guide.${guideKey}.verify`)}</p>
        </div>

        {/* Collapsible Troubleshooting Accordion */}
        <div className="rounded-xl border border-border/80 bg-muted/20 overflow-hidden">
          <button
            type="button"
            aria-expanded={troubleshootOpen}
            onClick={() => setTroubleshootOpen((prev) => !prev)}
            className="w-full flex items-center justify-between gap-2 px-4 py-3 text-left text-xs font-semibold text-foreground transition-colors hover:bg-muted/50 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
          >
            <span className="inline-flex items-center gap-2">
              <HelpCircle className="size-3.5 text-warning shrink-0" />
              <span>{t('setup.guide.troubleshooting')}</span>
            </span>
            <ChevronDown
              className={cn(
                'size-4 text-muted-foreground transition-transform duration-150',
                troubleshootOpen && 'rotate-180',
              )}
            />
          </button>
          {troubleshootOpen && (
            <div className="border-t border-border/70 px-4 py-3 text-xs text-muted-foreground leading-relaxed">
              {t(`setup.guide.${guideKey}.troubleshoot`)}
            </div>
          )}
        </div>
      </div>
    </div>
  )

  if (variant === 'drawer') {
    return (
      <div className="flex h-full flex-col bg-card text-card-foreground">
        {headerSection}
        {bodySection}
      </div>
    )
  }

  return (
    <Card className="h-fit gap-0 p-0 overflow-hidden">
      {headerSection}
      {bodySection}
    </Card>
  )
}
