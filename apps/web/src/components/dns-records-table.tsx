import type { DomainSetupView, SetupRecord } from '@openagentinbox/core'
import { Info } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { ProviderBrandIcon } from '@/components/brand-icons'
import { CopyButton } from '@/components/copy-button'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

const groups = ['verification', 'sending', 'receiving'] as const

export function DnsRecordsTable({ records, domain, services }: {
  records: SetupRecord[]
  domain: string
  services: DomainSetupView['services']
}) {
  const { t, i18n } = useTranslation()
  const sections = groups.map((group) => ({ group, records: records.filter((record) => record.group === group) }))
    .filter((section) => section.records.length > 0)

  function heading(group: SetupRecord['group']) {
    const service = group === 'verification' ? null : services[group]
    const help = t(`dnsTable.help.${group}`)
    return (
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          <span>{t(`dnsTable.group.${group}`)}</span>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button type="button" variant="ghost" size="icon-sm" className="size-6 text-muted-foreground" aria-label={help}>
                <Info className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>{help}</TooltipContent>
          </Tooltip>
        </div>
        {service && (
          <div className="flex min-w-0 items-center justify-end gap-1.5 text-right font-medium">
            <ProviderBrandIcon driver={service.driver} size="sm" />
            <span className="min-w-0 break-words">{service.name}</span>
          </div>
        )}
      </div>
    )
  }

  function optional(record: SetupRecord) {
    return record.optional && <Badge variant="outline">{t('domains.records.recommended')}</Badge>
  }

  function priority(record: SetupRecord) {
    return record.type === 'MX' ? t('dnsTable.priority', { n: record.priority ?? 10 }) : undefined
  }

  function current(record: SetupRecord) {
    return record.state !== 'ok' && record.current.length > 0 && (
      <p className="break-all text-xs text-warning-soft-foreground">
        {t('dnsTable.current', { values: new Intl.ListFormat(i18n.resolvedLanguage).format(record.current) })}
      </p>
    )
  }

  function status(record: SetupRecord) {
    const state = record.state === 'replace' ? 'update' : record.state
    return (
      <Badge className="max-w-full whitespace-normal" variant={state === 'ok' ? 'success' : state === 'missing' ? 'outline' : 'warning'}>
        {t(`dnsTable.state.${state}`)}
      </Badge>
    )
  }

  if (!sections.length) return null

  return (
    <>
      <div className="hidden overflow-hidden rounded-xl border border-border/80 sm:block">
        <Table className="table-fixed">
          <TableHeader>
            <TableRow>
              <TableHead scope="col" className="w-16 px-2.5">{t('domains.records.fields.type')}</TableHead>
              <TableHead scope="col" className="w-[28%] px-2.5">{t('domains.records.fields.host')}</TableHead>
              <TableHead scope="col" className="px-2.5">{t('domains.records.fields.value')}</TableHead>
              <TableHead scope="col" className="w-28 px-2.5 text-right">{t('dnsTable.status')}</TableHead>
            </TableRow>
          </TableHeader>
          {sections.map((section) => (
            <TableBody key={section.group} className="border-t border-border/80">
              <TableRow className="bg-muted/40">
                <TableHead scope="rowgroup" colSpan={4} className="h-auto whitespace-normal px-2.5 py-1.5 text-foreground">
                  {heading(section.group)}
                </TableHead>
              </TableRow>
              {section.records.map((record) => (
                <TableRow key={record.id}>
                  <TableCell className="px-2.5 py-2 align-top font-mono text-xs">{record.type}</TableCell>
                  <TableCell className="px-2.5 py-2 align-top">
                    <div className="flex flex-wrap items-center gap-1">
                      <code className="break-all font-mono text-xs" title={record.host === '@' ? domain : record.name}>{record.host}</code>
                      <CopyButton value={record.host} size="icon-sm" variant="ghost" />
                      {optional(record)}
                    </div>
                  </TableCell>
                  <TableCell className="space-y-1 px-2.5 py-2 align-top">
                    <div className="flex items-start gap-1.5">
                      <div className="min-w-0 space-y-0.5">
                        <code className="block break-all font-mono text-xs">{record.value}</code>
                        {record.type === 'MX' && <p className="text-xs text-muted-foreground">{priority(record)}</p>}
                      </div>
                      <CopyButton value={record.value} size="icon-sm" variant="ghost" className="shrink-0" />
                    </div>
                    {current(record)}
                  </TableCell>
                  <TableCell className="px-2.5 py-2 text-right align-top">{status(record)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          ))}
        </Table>
      </div>

      <div className="space-y-3 sm:hidden">
        {sections.map((section) => (
          <section key={section.group} className="space-y-2">
            <div className="rounded-lg bg-muted/40 px-2.5 py-1.5 text-xs font-semibold">{heading(section.group)}</div>
            {section.records.map((record) => (
              <div key={record.id} className="space-y-1.5 rounded-xl border border-border/80 bg-card p-3 text-xs">
                <Field label={t('domains.records.fields.type')} value={record.type} copy={false} />
                <Field label={t('domains.records.fields.host')} value={record.host} badge={optional(record)}
                  hint={record.host !== record.name ? t('domains.records.fullName', { name: record.name }) : undefined} />
                <Field label={t('domains.records.fields.value')} value={record.value} hint={priority(record)} />
                {current(record)}
                <div className="grid grid-cols-[4.5rem_1fr] items-center gap-2">
                  <span className="text-muted-foreground">{t('dnsTable.status')}</span>
                  <span>{status(record)}</span>
                </div>
              </div>
            ))}
          </section>
        ))}
      </div>
    </>
  )
}

export function Field({ label, value, hint, copy = true, badge }: {
  label: string
  value: string
  hint?: string
  copy?: boolean
  badge?: ReactNode
}) {
  return (
    <div className="grid grid-cols-[4.5rem_1fr] items-start gap-2">
      <span className="break-words pt-1 text-muted-foreground">{label}</span>
      <div className="min-w-0 space-y-0.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <code className="min-w-0 flex-1 break-all rounded-md bg-muted/50 px-2 py-1 font-mono ring-1 ring-border/60">{value}</code>
          {copy && <CopyButton value={value} size="icon-sm" variant="ghost" className="shrink-0" />}
        </div>
        {badge}
        {hint && <p className="break-all text-2xs text-muted-foreground">{hint}</p>}
      </div>
    </div>
  )
}
