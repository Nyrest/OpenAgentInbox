import { formatDate, formatTime } from '@openagentinbox/i18n'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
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
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useToast } from '@/components/ui/toast'
import { usePreferences } from '@/lib/preferences'
import { useWorkspace } from '@/lib/workspace'
import {
  applyCloudflareDns,
  createDomain,
  deleteDomain,
  detectCloudflareZone,
  getDomain,
  listDomains,
  previewCloudflareDns,
  verifyDomain,
} from '@/server/domains.functions'

export const Route = createFileRoute('/_app/domains')({
  component: DomainsPage,
})

type DnsPreview = Awaited<ReturnType<typeof previewCloudflareDns>>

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
    <div className="mx-auto max-w-6xl px-4 sm:px-6 py-6 space-y-6 animate-page-in" data-route="domains">
      <PageHeader
        icon={Globe}
        tone="cyan"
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
          tone="cyan"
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
              <TableRow className="bg-muted/35 hover:bg-muted/35">
                <TableHead className="pl-5">{t('domains.domainName')}</TableHead>
                <TableHead>{t('common.status')}</TableHead>
                <TableHead>{t('domains.cloudflareColumn')}</TableHead>
                <TableHead>{t('domains.lastVerifiedColumn')}</TableHead>
                <TableHead className="text-right pr-5">{t('common.actions')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {domains.map((d) => (
                <TableRow
                  key={d.id}
                  onClick={() => setDetailDomainId(d.id)}
                  className="group cursor-pointer hover:bg-accent/45 transition-colors"
                >
                  <TableCell className="pl-5 py-3.5">
                    <div className="flex items-center gap-3 min-w-0">
                      <TintedIcon icon={Globe} tone={d.status === 'verified' ? 'emerald' : 'cyan'} size="sm" />
                      <span className="font-mono text-sm font-semibold truncate text-foreground">{d.name}</span>
                    </div>
                  </TableCell>
                  <TableCell>
                    <StatusPulse
                      tone={d.status === 'verified' ? 'healthy' : d.status === 'failed' ? 'error' : 'warning'}
                      label={t(`common.${d.status}`)}
                    />
                  </TableCell>
                  <TableCell>
                    {d.cloudflareZoneId ? (
                      <Badge variant="outline" className="gap-1.5 font-mono text-[11px] border-orange-500/30 bg-orange-500/8 text-orange-700 dark:text-orange-300">
                        <ProviderMark driver="cloudflare" className="size-3" />
                        <span className="truncate max-w-36">{d.cloudflareZoneId}</span>
                      </Badge>
                    ) : (
                      <span className="text-xs text-muted-foreground">—</span>
                    )}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground tabular-nums">
                    {d.lastVerifiedAt
                      ? `${formatDate(new Date(d.lastVerifiedAt), locale, timezone, { month: 'short', day: 'numeric' })} ${formatTime(new Date(d.lastVerifiedAt), locale, timezone)}`
                      : '—'}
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
                        className="hover:bg-destructive/10"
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
          <div className="border-b border-border/80 bg-muted/35 px-6 py-4">
            <DialogHeader
              icon={
                <TintedIcon
                  icon={ShieldCheck}
                  tone={detail?.status === 'verified' ? 'emerald' : 'cyan'}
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
                <Skeleton className="h-32 w-full rounded-xl" />
                <Skeleton className="h-24 w-full rounded-xl" />
              </div>
            ) : (
              <>
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-xs font-semibold text-muted-foreground">{t('domains.dnsRecords')}</p>
                    <Button variant="outline" size="sm" onClick={() => void handleVerify(detail.id)} disabled={busy}>
                      <RefreshCw className={`size-3.5 text-primary ${busy ? 'animate-spin' : ''}`} />
                      <span>{busy ? t('domains.verifying') : t('domains.verifyDns')}</span>
                    </Button>
                  </div>
                  <div className="rounded-xl border border-border/80 overflow-hidden">
                    <Table>
                      <TableHeader>
                        <TableRow className="bg-muted/35 hover:bg-muted/35">
                          <TableHead>{t('domains.recordType')}</TableHead>
                          <TableHead>{t('domains.recordName')}</TableHead>
                          <TableHead>{t('domains.recordValue')}</TableHead>
                          <TableHead>{t('common.status')}</TableHead>
                          <TableHead className="w-10" />
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {detail.dnsRecords.map((rec) => (
                          <TableRow key={rec.id}>
                            <TableCell>
                              <Badge variant="info" className="font-mono text-[11px]">
                                {rec.type}
                              </Badge>
                            </TableCell>
                            <TableCell className="font-mono text-xs break-all">{rec.name}</TableCell>
                            <TableCell className="font-mono text-xs break-all max-w-xs">{rec.value}</TableCell>
                            <TableCell>
                              <Badge variant={rec.status === 'verified' ? 'success' : rec.status === 'failed' ? 'destructive' : 'warning'}>
                                {t(`common.${rec.status}`)}
                              </Badge>
                            </TableCell>
                            <TableCell>
                              <CopyButton value={rec.value} size="icon-sm" variant="ghost" />
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                </div>

                {/* Branded Cloudflare DNS Assistant */}
                <div className="rounded-xl border border-orange-500/25 bg-gradient-to-br from-orange-500/8 via-card to-card p-4 space-y-3.5">
                  <div className="flex items-start gap-3">
                    <ProviderBrandIcon driver="cloudflare" size="md" />
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-foreground">{t('domains.cloudflareTitle')}</p>
                      <p className="text-xs text-muted-foreground mt-0.5">{t('domains.cloudflareHint')}</p>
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
                          <span className="font-mono text-[11px]">{detail.cloudflareZoneId}</span>
                        </Badge>
                      )}
                    </div>
                  )}
                </div>
              </>
            )}
          </DialogBody>

          <DialogFooter className="border-t border-border/80 bg-muted/25 px-6 py-3.5 sm:justify-between">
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
            className="border-b bg-muted/30 px-6 py-4"
            icon={<TintedIcon icon={Globe} tone="cyan" />}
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
            className="border-b bg-muted/30 px-6 py-4"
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
                      className={`rounded-xl border p-3 text-xs space-y-1 ${
                        change.action === 'delete'
                          ? 'border-rose-500/30 bg-rose-500/6'
                          : change.action === 'update'
                            ? 'border-amber-500/30 bg-amber-500/6'
                            : 'border-emerald-500/30 bg-emerald-500/6'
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
