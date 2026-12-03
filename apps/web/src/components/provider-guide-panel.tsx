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
            <TintedIcon icon={BookOpen} tone="indigo" size="sm" />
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
        <div className="rounded-xl border border-indigo-500/20 bg-indigo-500/6 p-3">
          <p className="font-semibold text-foreground mb-1 flex items-center gap-1.5">
            <Sparkles className="size-3.5 text-indigo-500" />
            <span>{t('setup.guide.prerequisites')}</span>
          </p>
          <p className="text-muted-foreground leading-relaxed">{t(`setup.guide.${guideKey}.prereq`)}</p>
        </div>

        <div>
          <p className="font-semibold text-foreground mb-2.5">{t('setup.guide.externalSteps')}</p>
          <ol className="space-y-2.5">
            {Array.isArray(steps) &&
              steps.map((step, index) => (
                <li key={index} className="flex items-start gap-2.5 text-muted-foreground leading-relaxed">
                  <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/12 text-[11px] font-semibold text-primary mt-0.5">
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
              <p className="font-semibold text-foreground">{t('setup.guide.copyableValues')}</p>
              {copyableValues.map((item) => (
                <div key={item.label} className="rounded-xl border code-surface p-3 space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-medium text-slate-400">{item.label}</span>
                    <CopyButton
                      value={item.value}
                      size="icon-sm"
                      variant="ghost"
                      className="text-slate-300 hover:bg-white/10 hover:text-white"
                    />
                  </div>
                  <code className="block font-mono text-[11px] break-all text-cyan-200">{item.value}</code>
                </div>
              ))}
            </div>
          </>
        )}

        <Separator />

        <div className="grid gap-2.5">
          <div className="rounded-xl border bg-muted/35 p-3 space-y-1">
            <div className="flex items-center gap-1.5 font-semibold text-foreground">
              <Wrench className="size-3.5 text-indigo-500" />
              <span>{t('setup.guide.whatWeHandle')}</span>
            </div>
            <p className="text-muted-foreground leading-relaxed">{t(`setup.guide.${guideKey}.automated`)}</p>
          </div>

          <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/6 p-3 space-y-1">
            <div className="flex items-center gap-1.5 font-semibold text-emerald-700 dark:text-emerald-300">
              <CheckCircle2 className="size-3.5" />
              <span>{t('setup.guide.verifyStep')}</span>
            </div>
            <p className="text-muted-foreground leading-relaxed">{t(`setup.guide.${guideKey}.verify`)}</p>
          </div>

          <div className="rounded-xl border border-amber-500/25 bg-amber-500/6 p-3 space-y-1">
            <div className="flex items-center gap-1.5 font-semibold text-amber-800 dark:text-amber-300">
              <HelpCircle className="size-3.5" />
              <span>{t('setup.guide.troubleshooting')}</span>
            </div>
            <p className="text-muted-foreground leading-relaxed">{t(`setup.guide.${guideKey}.troubleshoot`)}</p>
          </div>
        </div>
      </CardContent>
    </Card>
  )
}
