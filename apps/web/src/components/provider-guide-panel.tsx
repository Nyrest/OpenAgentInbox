import { BookOpen, CheckCircle2, ExternalLink, HelpCircle, Wrench } from 'lucide-react'
import { useTranslation } from 'react-i18next'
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
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <BookOpen className="size-4 text-muted-foreground" />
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
        <div>
          <p className="font-medium text-foreground mb-1">{t('setup.guide.prerequisites')}</p>
          <p className="text-muted-foreground leading-relaxed">{t(`setup.guide.${guideKey}.prereq`)}</p>
        </div>

        <Separator />

        <div>
          <p className="font-medium text-foreground mb-2">{t('setup.guide.externalSteps')}</p>
          <ol className="space-y-2 list-decimal pl-4 text-muted-foreground leading-relaxed">
            {Array.isArray(steps) &&
              steps.map((step, index) => (
                <li key={index} className="pl-1">
                  {step}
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
                <div key={item.label} className="rounded-md border bg-muted/40 p-2.5 space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-medium text-muted-foreground">{item.label}</span>
                    <CopyButton value={item.value} size="icon-sm" variant="ghost" />
                  </div>
                  <code className="block font-mono text-[11px] break-all text-foreground">{item.value}</code>
                </div>
              ))}
            </div>
          </>
        )}

        <Separator />

        <div className="space-y-1.5">
          <div className="flex items-center gap-1.5 font-medium text-foreground">
            <Wrench className="size-3.5 text-muted-foreground" />
            <span>{t('setup.guide.whatWeHandle')}</span>
          </div>
          <p className="text-muted-foreground leading-relaxed">{t(`setup.guide.${guideKey}.automated`)}</p>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center gap-1.5 font-medium text-foreground">
            <CheckCircle2 className="size-3.5 text-emerald-600 dark:text-emerald-400" />
            <span>{t('setup.guide.verifyStep')}</span>
          </div>
          <p className="text-muted-foreground leading-relaxed">{t(`setup.guide.${guideKey}.verify`)}</p>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center gap-1.5 font-medium text-foreground">
            <HelpCircle className="size-3.5 text-amber-600 dark:text-amber-400" />
            <span>{t('setup.guide.troubleshooting')}</span>
          </div>
          <p className="text-muted-foreground leading-relaxed">{t(`setup.guide.${guideKey}.troubleshoot`)}</p>
        </div>
      </CardContent>
    </Card>
  )
}
