import { formatDate, formatTime } from '@openagentinbox/i18n'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  CircleDashed,
  Globe,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { ProviderBrandIcon, ProviderMark, StatusPulse, TintedIcon } from '@/components/brand-icons'
import { CopyButton } from '@/components/copy-button'
import { EmptyState, PageHeader } from '@/components/page-header'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useToast } from '@/components/ui/toast'
import { usePreferences } from '@/lib/preferences'
import { cn } from '@/lib/utils'
import { useWorkspace } from '@/lib/workspace'
import {
  applyCloudflareDns,
  createDomain,
  deleteDomain,
  detectCloudflareZone,
  getDomain,
  listDomains,
  previewCloudflareDns,
  updateDomain,
  verifyDomain,
} from '@/server/domains.functions'

export const Route = createFileRoute('/_app/domains')({
  component: DomainsPage,
})

type DnsPreview = Awaited<ReturnType<typeof previewCloudflareDns>>
type DomainRecordInput =
  | { type: 'MX'; name: string; content: string; priority: number }
  | { type: 'TXT'; name: string; content: string }
  | { type: 'CNAME'; name: string; content: string }

function classifyRecord(record: { type: string; name: string; value: string }, domainName: string) {
  if (record.type === 'TXT' && record.name === `_openagentinbox.${domainName}`) return 'ownership' as const
  if (record.type === 'MX') return 'mx' as const
  if (record.type === 'TXT' && /^v=spf1(?:\s|$)/i.test(record.value.trim())) return 'spf' as const
  if (record.name.includes('._domainkey.')) return 'dkim' as const
  if (record.type === 'TXT' && record.name === `_dmarc.${domainName}`) return 'dmarc' as const
  return 'custom' as const
}

function DomainsPage() {
  const { t } = useTranslation()
  const { notify } = useToast()
  const { locale, timezone } = usePreferences()
  const { organizationId } = useWorkspace()
  const queryClient = useQueryClient()

  const [detailDomainId, setDetailDomainId] = useState<string | null>(null)
  const [addOpen, setAddOpen] = useState(false)
  const [domainName, setDomainName] = useState('')
  const [busy, setBusy] = useState(false)
  const [preview, setPreview] = useState<DnsPreview | null>(null)
  const [previewOpen, setPreviewOpen] = useState(false)

  // Add DNS Record inline form state
  const [recordFormOpen, setRecordFormOpen] = useState(false)
  const [recType, setRecType] = useState<'MX' | 'TXT' | 'CNAME'>('MX')
  const [recName, setRecName] = useState('@')
  const [recValue, setRecValue] = useState('')
  const [recPriority, setRecPriority] = useState('10')

  const domainsQuery = useQuery({
    queryKey: ['domains', organizationId],
    enabled: Boolean(organizationId),
    queryFn: () => listDomains({ data: { organizationId: organizationId! } }),
  })

  const domains = domainsQuery.data ?? []

  const detailQuery = useQuery({
    queryKey: ['domain-detail', organizationId, detailDomainId],
    enabled: Boolean(organizationId && detailDomainId),
    queryFn: () => getDomain({ data: { organizationId: organizationId!, domainId: detailDomainId! } }),
  })

  const detail = detailQuery.data

  async function handleAdd(event: FormEvent) {
    event.preventDefault()
    if (!organizationId) return
    setBusy(true)
    try {
      const created = await createDomain({ data: { organizationId, domain: { name: domainName.trim() } } })
      void queryClient.invalidateQueries({ queryKey: ['domains', organizationId] })
      setDomainName('')
      setAddOpen(false)
      setDetailDomainId(created.id)
      notify(t('common.savedSuccessfully'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  async function handleVerify(domainId: string) {
    if (!organizationId) return
    setBusy(true)
    try {
      await verifyDomain({ data: { organizationId, domainId } })
      void queryClient.invalidateQueries({ queryKey: ['domains', organizationId] })
      void queryClient.invalidateQueries({ queryKey: ['domain-detail', organizationId, domainId] })
      notify(t('common.savedSuccessfully'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  async function handleDelete(domainId: string, name: string) {
    if (!organizationId || !window.confirm(t('domains.deleteConfirm', { name }))) return
    try {
      await deleteDomain({ data: { organizationId, domainId } })
      if (detailDomainId === domainId) setDetailDomainId(null)
      void queryClient.invalidateQueries({ queryKey: ['domains', organizationId] })
      notify(t('common.deletedSuccessfully'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    }
  }

  async function handleDetectZone() {
    if (!organizationId || !detail) return
    setBusy(true)
    try {
      const zone = await detectCloudflareZone({ data: { organizationId, domainId: detail.id } })
      void queryClient.invalidateQueries({ queryKey: ['domains', organizationId] })
      void queryClient.invalidateQueries({ queryKey: ['domain-detail', organizationId, detail.id] })
      notify(
        zone ? t('domains.zoneDetected', { zone: zone.name }) : t('domains.zoneNotFound'),
        zone ? 'success' : 'error',
      )
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  function managedRecordsForDetail(): DomainRecordInput[] {
    if (!detail) return []
    return detail.dnsRecords
      .filter((r) => !(r.type === 'TXT' && r.name === `_openagentinbox.${detail.name}`))
      .filter((r) => r.type === 'MX' || r.type === 'TXT' || r.type === 'CNAME')
      .map((r) =>
        r.type === 'MX'
          ? { type: 'MX' as const, name: r.name, content: r.value, priority: r.details.priority ?? 10 }
          : r.type === 'CNAME'
            ? { type: 'CNAME' as const, name: r.name, content: r.value }
            : { type: 'TXT' as const, name: r.name, content: r.value },
      )
  }

  async function saveManagedRecords(nextRecords: DomainRecordInput[]) {
    if (!organizationId || !detail) return
    setBusy(true)
    try {
      await updateDomain({
        data: { organizationId, domainId: detail.id, changes: { dnsRecords: nextRecords } },
      })
      void queryClient.invalidateQueries({ queryKey: ['domain-detail', organizationId, detail.id] })
      notify(t('common.savedSuccessfully'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  async function handleAddDnsRecord(event: FormEvent) {
    event.preventDefault()
    if (!detail || !recName.trim() || !recValue.trim()) return
    const nextItem: DomainRecordInput =
      recType === 'MX'
        ? { type: 'MX', name: recName.trim(), content: recValue.trim(), priority: Math.max(0, Math.min(65535, Number(recPriority) || 10)) }
        : recType === 'CNAME'
          ? { type: 'CNAME', name: recName.trim(), content: recValue.trim() }
          : { type: 'TXT', name: recName.trim(), content: recValue.trim() }
    await saveManagedRecords([...managedRecordsForDetail(), nextItem])
    setRecValue('')
    setRecordFormOpen(false)
  }

  async function handleRemoveDnsRecord(recordId: string) {
    if (!detail) return
    const remaining: DomainRecordInput[] = detail.dnsRecords
      .filter((r) => r.id !== recordId)
      .filter((r) => !(r.type === 'TXT' && r.name === `_openagentinbox.${detail.name}`))
      .filter((r) => r.type === 'MX' || r.type === 'TXT' || r.type === 'CNAME')
      .map((r) =>
        r.type === 'MX'
          ? { type: 'MX' as const, name: r.name, content: r.value, priority: r.details.priority ?? 10 }
          : r.type === 'CNAME'
            ? { type: 'CNAME' as const, name: r.name, content: r.value }
            : { type: 'TXT' as const, name: r.name, content: r.value },
      )
    await saveManagedRecords(remaining)
  }

  function applyPreset(preset: { type: 'MX' | 'TXT' | 'CNAME'; name: string; content: string; priority?: number }) {
    setRecordFormOpen(true)
    setRecType(preset.type)
    setRecName(preset.name)
    setRecValue(preset.content)
    if (preset.priority !== undefined) setRecPriority(String(preset.priority))
  }

  function desiredRecordsForDetail() {
    if (!detail) return []
    return detail.dnsRecords
      .filter((r) => r.type === 'MX' || r.type === 'TXT' || r.type === 'CNAME')
      .map((r) =>
        r.type === 'MX'
          ? { type: 'MX' as const, name: r.name, content: r.value, priority: r.details.priority ?? 10 }
          : r.type === 'CNAME'
            ? { type: 'CNAME' as const, name: r.name, content: r.value }
            : { type: 'TXT' as const, name: r.name, content: r.value },
      )
  }

  async function handlePreviewDns() {
    if (!organizationId || !detail) return
    const records = desiredRecordsForDetail()
    if (records.length === 0) return
    setBusy(true)
    try {
      const res = await previewCloudflareDns({ data: { organizationId, domainId: detail.id, records } })
      setPreview(res)
      setPreviewOpen(true)
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  async function handleApplyDns() {
    if (!organizationId || !detail || !preview) return
    const records = desiredRecordsForDetail()
    setBusy(true)
    try {
      await applyCloudflareDns({
        data: {
          organizationId,
          domainId: detail.id,
          records,
          confirmationToken: preview.requiresConfirmation ? preview.confirmationToken : undefined,
          previewExpiresAt: preview.requiresConfirmation ? preview.expiresAt : undefined,
        },
      })
      setPreviewOpen(false)
      setPreview(null)
      notify(t('common.savedSuccessfully'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="workspace-page animate-page-in" data-route="domains">
      <PageHeader
        icon={Globe}
        title={t('domains.title')}
        description={t('domains.subtitle')}
        actions={
          <Button size="sm" onClick={() => setAddOpen(true)} disabled={!organizationId}>
            <Plus className="size-3.5" />
            <span>{t('domains.addDomain')}</span>
          </Button>
        }
      />

      {domainsQuery.isLoading ? (
        <Skeleton className="h-64 w-full rounded-xl" />
      ) : domains.length === 0 ? (
        <EmptyState
          icon={Globe}
          title={t('domains.emptyTitle')}
          description={t('domains.emptyHint')}
          action={
            <Button size="sm" onClick={() => setAddOpen(true)}>
              <Plus className="size-3.5" />
              <span>{t('domains.addDomain')}</span>
            </Button>
          }
        />
      ) : (
        <Card className="overflow-hidden p-0">
          <Table>
            <TableHeader>
              <TableRow className="bg-muted/50 hover:bg-muted/50">
                <TableHead className="pl-5">{t('domains.domainName')}</TableHead>
                <TableHead>{t('common.status')}</TableHead>
                <TableHead className="text-right pr-5">{t('common.actions')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {domains.map((d) => (
                <TableRow
                  key={d.id}
                  onClick={() => setDetailDomainId(d.id)}
                  className="group cursor-pointer"
                >
                  <TableCell className="pl-5 py-3.5">
                    <div className="flex items-center gap-3 min-w-0">
                      <TintedIcon icon={Globe} tone={d.status === 'verified' ? 'success' : 'neutral'} size="sm" />
                      <span className="font-mono text-sm font-medium truncate text-foreground">{d.name}</span>
                    </div>
                  </TableCell>
                  <TableCell>
                    <StatusPulse
                      tone={d.status === 'verified' ? 'healthy' : d.status === 'failed' ? 'error' : 'warning'}
                      label={t(`common.${d.status}`)}
                    />
                  </TableCell>
                  <TableCell className="text-right pr-5">
                    <div className="inline-flex items-center justify-end gap-1" onClick={(e) => e.stopPropagation()}>
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-8 gap-1"
                        onClick={() => setDetailDomainId(d.id)}
                      >
                        <span>{t('domains.viewDetails')}</span>
                        <ChevronRight className="size-3.5 text-muted-foreground group-hover:translate-x-0.5 transition-transform" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        disabled={busy}
                        title={t('domains.verifyDns')}
                        aria-label={t('domains.verifyDns')}
                        onClick={() => void handleVerify(d.id)}
                      >
                        <RefreshCw className="size-3.5 text-primary" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        className="hover:bg-destructive-soft"
                        title={t('common.delete')}
                        aria-label={t('common.delete')}
                        onClick={() => void handleDelete(d.id, d.name)}
                      >
                        <Trash2 className="size-3.5 text-destructive" />
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}

      {/* Domain Details Modal (Opens when clicking a domain row) */}
      <Dialog open={Boolean(detailDomainId)} onOpenChange={(open) => !open && setDetailDomainId(null)}>
        <DialogContent padded={false} className="max-w-3xl">
          <div className="border-b px-6 py-4">
            <DialogHeader
              icon={
                <TintedIcon
                  icon={ShieldCheck}
                  tone={detail?.status === 'verified' ? 'success' : 'primary'}
                  size="md"
                />
              }
            >
              <div className="flex flex-wrap items-center gap-2.5">
                <DialogTitle className="font-mono text-base">{detail?.name ?? t('common.loading')}</DialogTitle>
                {detail && (
                  <StatusPulse
                    tone={detail.status === 'verified' ? 'healthy' : detail.status === 'failed' ? 'error' : 'warning'}
                    label={t(`common.${detail.status}`)}
                  />
                )}
              </div>
              <DialogDescription>
                {detail?.lastVerifiedAt
                  ? t('domains.verifiedAt', {
                      time: `${formatDate(new Date(detail.lastVerifiedAt), locale, timezone)} ${formatTime(new Date(detail.lastVerifiedAt), locale, timezone)}`,
                    })
                  : t('domains.subtitle')}
              </DialogDescription>
            </DialogHeader>
          </div>

          <DialogBody className="space-y-5">
            {detailQuery.isLoading || !detail ? (
              <div className="space-y-3">
                <Skeleton className="h-32 w-full rounded-lg" />
                <Skeleton className="h-24 w-full rounded-lg" />
              </div>
            ) : (
              <>
                {/* Email DNS Readiness Checklist */}
                <div className="flex flex-wrap items-center gap-2">
                  {(['ownership', 'mx', 'spf', 'dkim', 'dmarc'] as const).map((kind) => {
                    const matched = detail.dnsRecords.filter((r) => classifyRecord(r, detail.name) === kind)
                    const allVerified = matched.length > 0 && matched.every((r) => r.status === 'verified')
                    const anyFailed = matched.some((r) => r.status === 'failed')
                    return (
                      <div
                        key={kind}
                        className={cn(
                          'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-2xs font-medium',
                          allVerified
                            ? 'border-success-border bg-success-soft text-success-soft-foreground'
                            : anyFailed
                              ? 'border-destructive-border bg-destructive-soft text-destructive-soft-foreground'
                              : matched.length > 0
                                ? 'border-warning-border bg-warning-soft text-warning-soft-foreground'
                                : 'border-border bg-muted/40 text-muted-foreground',
                        )}
                      >
                        {allVerified ? (
                          <CheckCircle2 className="size-3 shrink-0" />
                        ) : anyFailed ? (
                          <AlertCircle className="size-3 shrink-0" />
                        ) : (
                          <CircleDashed className="size-3 shrink-0" />
                        )}
                        <span>{t(`domains.checklist.${kind}`)}</span>
                        {matched.length === 0 && (
                          <span className="opacity-70">· {t('domains.checklist.notConfigured')}</span>
                        )}
                      </div>
                    )
                  })}
                </div>

                {/* DNS Records Table & Inline Editor */}
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="eyebrow">{t('domains.dnsRecords')}</p>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setRecordFormOpen((prev) => !prev)}
                        disabled={busy}
                      >
                        <Plus className="size-3.5" />
                        <span>{t('domains.addRecord')}</span>
                      </Button>
                      <Button variant="outline" size="sm" onClick={() => void handleVerify(detail.id)} disabled={busy}>
                        <RefreshCw className={`size-3.5 text-primary ${busy ? 'animate-spin' : ''}`} />
                        <span>{busy ? t('domains.verifying') : t('domains.verifyDns')}</span>
                      </Button>
                    </div>
                  </div>

                  {recordFormOpen && (
                    <form
                      onSubmit={handleAddDnsRecord}
                      className="rounded-xl border border-border/80 bg-muted/30 p-4 space-y-3.5"
                    >
                      {/* Quick Official Presets */}
                      <div className="space-y-1.5">
                        <p className="eyebrow">{t('domains.quickPresets')}</p>
                        <div className="flex flex-wrap gap-1.5">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-7 text-2xs"
                            onClick={() => applyPreset({ type: 'TXT', name: '_dmarc', content: 'v=DMARC1; p=none;' })}
                          >
                            {t('domains.presetDmarc')}
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-7 text-2xs"
                            onClick={() => applyPreset({ type: 'TXT', name: '@', content: 'v=spf1 include:_spf.mx.cloudflare.net ~all' })}
                          >
                            {t('domains.presetCloudflareSpf')}
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-7 text-2xs"
                            onClick={() => applyPreset({ type: 'TXT', name: '@', content: 'v=spf1 include:amazonses.com ~all' })}
                          >
                            {t('domains.presetSesSpf')}
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-7 text-2xs"
                            onClick={() =>
                              applyPreset({
                                type: 'MX',
                                name: '@',
                                content: 'inbound-smtp.us-east-1.amazonaws.com',
                                priority: 10,
                              })
                            }
                          >
                            {t('domains.presetSesMx')}
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-7 text-2xs"
                            onClick={() => applyPreset({ type: 'TXT', name: 'send', content: 'v=spf1 include:amazonses.com ~all' })}
                          >
                            {t('domains.presetResendSpf')}
                          </Button>
                        </div>
                      </div>

                      <div className="grid gap-3 sm:grid-cols-12">
                        <div className="space-y-1.5 sm:col-span-3">
                          <Label>{t('domains.recordType')}</Label>
                          <Select value={recType} onValueChange={(v) => setRecType(v as 'MX' | 'TXT' | 'CNAME')}>
                            <SelectTrigger>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="MX">MX</SelectItem>
                              <SelectItem value="TXT">TXT</SelectItem>
                              <SelectItem value="CNAME">CNAME</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                        <div className={cn('space-y-1.5', recType === 'MX' ? 'sm:col-span-6' : 'sm:col-span-9')}>
                          <Label htmlFor="dns-rec-name">{t('domains.recordName')}</Label>
                          <Input
                            id="dns-rec-name"
                            value={recName}
                            onChange={(e) => setRecName(e.target.value)}
                            placeholder={t('domains.recordHostPlaceholder')}
                            className="font-mono text-xs"
                            required
                          />
                        </div>
                        {recType === 'MX' && (
                          <div className="space-y-1.5 sm:col-span-3">
                            <Label htmlFor="dns-rec-prio">{t('domains.recordPriority')}</Label>
                            <Input
                              id="dns-rec-prio"
                              type="number"
                              min={0}
                              max={65535}
                              value={recPriority}
                              onChange={(e) => setRecPriority(e.target.value)}
                              className="font-mono text-xs"
                              required
                            />
                          </div>
                        )}
                        <div className="space-y-1.5 sm:col-span-12">
                          <Label htmlFor="dns-rec-value">{t('domains.recordValue')}</Label>
                          <Input
                            id="dns-rec-value"
                            value={recValue}
                            onChange={(e) => setRecValue(e.target.value)}
                            placeholder={t('domains.recordValuePlaceholder')}
                            className="font-mono text-xs"
                            required
                          />
                        </div>
                      </div>

                      <div className="flex justify-end gap-2">
                        <Button type="button" variant="ghost" size="sm" onClick={() => setRecordFormOpen(false)}>
                          {t('common.cancel')}
                        </Button>
                        <Button type="submit" size="sm" disabled={busy}>
                          {busy ? t('common.saving') : t('common.add')}
                        </Button>
                      </div>
                    </form>
                  )}

                  <div className="rounded-xl border border-border/80 overflow-hidden">
                    <Table>
                      <TableHeader>
                        <TableRow className="bg-muted/50 hover:bg-muted/50">
                          <TableHead>{t('domains.recordType')}</TableHead>
                          <TableHead>{t('domains.recordName')}</TableHead>
                          <TableHead>{t('domains.recordPriority')}</TableHead>
                          <TableHead>{t('domains.recordValue')}</TableHead>
                          <TableHead>{t('common.status')}</TableHead>
                          <TableHead className="w-10" />
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {detail.dnsRecords.map((rec) => {
                          const kind = classifyRecord(rec, detail.name)
                          const isOwnership = kind === 'ownership'
                          return (
                            <TableRow key={rec.id}>
                              <TableCell>
                                <div className="flex items-center gap-1.5">
                                  <Badge variant="secondary" className="font-mono">
                                    {rec.type}
                                  </Badge>
                                  {kind !== 'custom' && kind !== 'mx' && (
                                    <Badge variant="outline" className="text-[10px]">
                                      {t(`domains.checklist.${kind}`)}
                                    </Badge>
                                  )}
                                </div>
                              </TableCell>
                              <TableCell className="font-mono text-xs break-all">
                                <div className="flex items-center gap-1.5">
                                  <span className="break-all">{rec.name}</span>
                                  <CopyButton value={rec.name} size="icon-sm" variant="ghost" className="size-6 shrink-0" />
                                </div>
                              </TableCell>
                              <TableCell className="font-mono text-xs tabular-nums text-muted-foreground">
                                {rec.type === 'MX' ? (rec.details.priority ?? 10) : '—'}
                              </TableCell>
                              <TableCell className="font-mono text-xs break-all max-w-xs">
                                <div className="flex items-center gap-1.5">
                                  <span className="break-all">{rec.value}</span>
                                  <CopyButton value={rec.value} size="icon-sm" variant="ghost" className="size-6 shrink-0" />
                                </div>
                              </TableCell>
                              <TableCell>
                                <Badge
                                  variant={
                                    rec.status === 'verified' ? 'success' : rec.status === 'failed' ? 'destructive' : 'warning'
                                  }
                                >
                                  {t(`common.${rec.status}`)}
                                </Badge>
                              </TableCell>
                              <TableCell>
                                {!isOwnership && (
                                  <Button
                                    variant="ghost"
                                    size="icon-sm"
                                    className="size-7 hover:bg-destructive-soft"
                                    disabled={busy}
                                    aria-label={t('common.delete')}
                                    onClick={() => void handleRemoveDnsRecord(rec.id)}
                                  >
                                    <Trash2 className="size-3.5 text-destructive" />
                                  </Button>
                                )}
                              </TableCell>
                            </TableRow>
                          )
                        })}
                      </TableBody>
                    </Table>
                  </div>
                </div>

                {/* Optional Cloudflare DNS Assistant */}
                <div className="rounded-xl border border-border/80 bg-muted/20 p-4 space-y-3">
                  <div className="flex items-start gap-3">
                    <ProviderBrandIcon driver="cloudflare" size="md" />
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-foreground">{t('domains.cloudflareTitle')}</p>
                      <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed">
                        {t('domains.optionalCloudflareNote')}
                      </p>
                    </div>
                  </div>
                  {detail.status !== 'verified' ? (
                    <Alert>
                      <AlertDescription>{t('domains.verifyBeforeCloudflare')}</AlertDescription>
                    </Alert>
                  ) : (
                    <div className="flex flex-wrap items-center gap-2">
                      <Button variant="outline" size="sm" onClick={handleDetectZone} disabled={busy}>
                        <ProviderMark driver="cloudflare" className="size-3.5" />
                        <span>{t('domains.detectZone')}</span>
                      </Button>
                      <Button size="sm" onClick={handlePreviewDns} disabled={busy}>
                        {t('domains.previewDns')}
                      </Button>
                      {detail.cloudflareZoneId && (
                        <Badge variant="success" className="gap-1">
                          <CheckCircle2 className="size-3" />
                          <span className="font-mono">{detail.cloudflareZoneId}</span>
                        </Badge>
                      )}
                    </div>
                  )}
                </div>
              </>
            )}
          </DialogBody>

          <DialogFooter className="border-t bg-muted/40 px-6 py-3.5 sm:justify-between">
            {detail ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="text-destructive hover:text-destructive hover:bg-destructive/10"
                onClick={() => void handleDelete(detail.id, detail.name)}
              >
                <Trash2 className="size-3.5" />
                <span>{t('common.delete')}</span>
              </Button>
            ) : (
              <span />
            )}
            <Button type="button" variant="outline" size="sm" onClick={() => setDetailDomainId(null)}>
              {t('common.close')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Add Domain Modal */}
      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent padded={false}>
          <DialogHeader
            className="border-b px-6 py-4"
            icon={<TintedIcon icon={Globe} tone="primary" />}
          >
            <DialogTitle>{t('domains.addDomain')}</DialogTitle>
            <DialogDescription>{t('domains.subtitle')}</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleAdd}>
            <DialogBody>
              <div className="space-y-1.5">
                <Label htmlFor="domain-name">{t('domains.domainName')}</Label>
                <Input
                  id="domain-name"
                  className="font-mono text-sm"
                  value={domainName}
                  onChange={(e) => setDomainName(e.target.value)}
                  placeholder={t('domains.domainPlaceholder')}
                  required
                />
              </div>
            </DialogBody>
            <DialogFooter className="border-t bg-muted/20 px-6 py-3.5">
              <Button type="button" variant="outline" size="sm" onClick={() => setAddOpen(false)}>
                {t('common.cancel')}
              </Button>
              <Button type="submit" size="sm" disabled={busy}>
                {busy ? t('common.creating') : t('common.add')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* DNS Diff Preview & Explicit MX/SPF Overwrite Confirmation Modal */}
      <Dialog open={previewOpen} onOpenChange={setPreviewOpen}>
        <DialogContent padded={false} className="max-w-2xl">
          <DialogHeader
            className="border-b px-6 py-4"
            icon={<ProviderBrandIcon driver="cloudflare" size="md" />}
          >
            <DialogTitle>{t('domains.dnsDiffTitle')}</DialogTitle>
            <DialogDescription className="font-mono">{detail?.name}</DialogDescription>
          </DialogHeader>
          {preview && (
            <DialogBody>
              {preview.requiresConfirmation && (
                <Alert variant="warning">
                  <AlertTriangle className="size-4" />
                  <AlertTitle>{t('domains.dnsOverwriteWarningTitle')}</AlertTitle>
                  <AlertDescription>{t('domains.dnsOverwriteWarningBody')}</AlertDescription>
                </Alert>
              )}
              {preview.changes.length === 0 ? (
                <p className="text-sm text-muted-foreground">{t('domains.dnsNoChanges')}</p>
              ) : (
                <div className="space-y-2">
                  {preview.changes.map((change, idx) => (
                    <div
                      key={idx}
                      className={`rounded-lg border p-3 text-xs space-y-1 ${
                        change.action === 'delete'
                          ? 'border-destructive-border bg-destructive-soft'
                          : change.action === 'update'
                            ? 'border-warning-border bg-warning-soft'
                            : 'border-success-border bg-success-soft'
                      }`}
                    >
                      <Badge
                        variant={
                          change.action === 'delete'
                            ? 'destructive'
                            : change.action === 'update'
                              ? 'warning'
                              : 'success'
                        }
                      >
                        {t(`domains.dnsAction.${change.action}`)}
                      </Badge>
                      {'before' in change && change.before && (
                        <p className="font-mono text-muted-foreground line-through break-all">
                          {change.before.type} {change.before.name} → {change.before.content}
                        </p>
                      )}
                      {'after' in change && change.after && (
                        <p className="font-mono text-foreground break-all">
                          {change.after.type} {change.after.name} → {change.after.content}
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </DialogBody>
          )}
          <DialogFooter className="border-t bg-muted/20 px-6 py-3.5">
            <Button type="button" variant="outline" size="sm" onClick={() => setPreviewOpen(false)}>
              {t('common.cancel')}
            </Button>
            {preview && preview.changes.length > 0 && (
              <Button
                variant={preview.requiresConfirmation ? 'destructive' : 'default'}
                size="sm"
                onClick={handleApplyDns}
                disabled={busy}
              >
                {preview.requiresConfirmation ? t('domains.confirmApplyDns') : t('domains.applyDns')}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
