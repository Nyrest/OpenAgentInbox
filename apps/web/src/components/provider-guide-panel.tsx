import { BookOpen, CheckCircle2, ExternalLink, HelpCircle, Sparkles, Wrench } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { TintedIcon } from './brand-icons'
import { CopyButton } from './copy-button'
import { Button } from './ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card'
import { Separator } from './ui/separator'
import { VERIFIED_VENDOR_LINKS, type GuideKey } from '@/lib/vendor-guides'

export function ProviderGuidePanel({
  guideKey,
  copyableValues,
}: {
  guideKey: GuideKey
  copyableValues?: { label: string; value: string }[]
}) {
  const { t } = useTranslation()
  const links = VERIFIED_VENDOR_LINKS[guideKey]
  const steps = t(`setup.guide.${guideKey}.steps`, { returnObjects: true }) as readonly string[]

  return (
    <Card className="h-fit">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-center gap-2.5">
            <TintedIcon icon={BookOpen} tone="neutral" size="sm" />
            <CardTitle>{t('setup.guide.title')}</CardTitle>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {links.dashboardUrl && (
              <Button variant="outline" size="sm" asChild>
                <a href={links.dashboardUrl} target="_blank" rel="noreferrer">
                  <span>{t('common.openDashboard')}</span>
                  <ExternalLink className="size-3" />
                </a>
              </Button>
            )}
            {links.docsUrl && (
              <Button variant="ghost" size="sm" asChild>
                <a href={links.docsUrl} target="_blank" rel="noreferrer">
                  <span>{t('common.viewDocs')}</span>
                  <ExternalLink className="size-3" />
                </a>
              </Button>
            )}
          </div>
        </div>
        <CardDescription>{t(`setup.guide.${guideKey}.summary`)}</CardDescription>
      </CardHeader>

      <CardContent className="space-y-4 text-xs">
        <div className="rounded-lg border border-info-border bg-info-soft p-3">
          <p className="font-medium text-info-soft-foreground mb-1 flex items-center gap-1.5">
            <Sparkles className="size-3.5" />
            <span>{t('setup.guide.prerequisites')}</span>
          </p>
          <p className="text-foreground/80 leading-relaxed">{t(`setup.guide.${guideKey}.prereq`)}</p>
        </div>

        <div>
          <p className="font-medium text-foreground mb-2.5">{t('setup.guide.externalSteps')}</p>
          <ol className="space-y-2.5">
            {Array.isArray(steps) &&
              steps.map((step, index) => (
                <li key={index} className="flex items-start gap-2.5 text-muted-foreground leading-relaxed">
                  <span aria-hidden="true" className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-accent text-2xs font-semibold text-accent-foreground mt-0.5">
                    {index + 1}
                  </span>
                  <span className="flex-1">{step}</span>
                </li>
              ))}
          </ol>
        </div>

        {copyableValues && copyableValues.length > 0 && (
          <>
            <Separator />
            <div className="space-y-2">
              <p className="font-medium text-foreground">{t('setup.guide.copyableValues')}</p>
              {copyableValues.map((item) => (
                <div key={item.label} className="rounded-lg border code-surface p-3 space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-2xs font-medium text-code-muted">{item.label}</span>
                    <CopyButton value={item.value} size="icon-sm" onCode className="border-0" />
                  </div>
                  <code className="block font-mono text-2xs break-all text-code-accent">{item.value}</code>
                </div>
              ))}
            </div>
          </>
        )}

        <Separator />

        <div className="grid gap-2.5">
          <div className="rounded-lg border bg-muted/50 p-3 space-y-1">
            <div className="flex items-center gap-1.5 font-medium text-foreground">
              <Wrench className="size-3.5 text-muted-foreground" />
              <span>{t('setup.guide.whatWeHandle')}</span>
            </div>
            <p className="text-muted-foreground leading-relaxed">{t(`setup.guide.${guideKey}.automated`)}</p>
          </div>

          <div className="rounded-lg border border-success-border bg-success-soft p-3 space-y-1">
            <div className="flex items-center gap-1.5 font-medium text-success-soft-foreground">
              <CheckCircle2 className="size-3.5" />
              <span>{t('setup.guide.verifyStep')}</span>
            </div>
            <p className="text-foreground/80 leading-relaxed">{t(`setup.guide.${guideKey}.verify`)}</p>
          </div>

          <div className="rounded-lg border border-warning-border bg-warning-soft p-3 space-y-1">
            <div className="flex items-center gap-1.5 font-medium text-warning-soft-foreground">
              <HelpCircle className="size-3.5" />
              <span>{t('setup.guide.troubleshooting')}</span>
            </div>
            <p className="text-foreground/80 leading-relaxed">{t(`setup.guide.${guideKey}.troubleshoot`)}</p>
          </div>
        </div>
      </CardContent>
    </Card>
  )
}
