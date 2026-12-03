import { formatDate, formatTime } from '@openagentinbox/i18n'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import { AlertTriangle, CheckCircle2, Cloud, Globe, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { CopyButton } from '@/components/copy-button'
import { EmptyState, PageHeader } from '@/components/page-header'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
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

  const [selectedId, setSelectedId] = useState<string | null>(null)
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
  const activeDomainId = selectedId ?? domains[0]?.id ?? null

  const detailQuery = useQuery({
    queryKey: ['domain-detail', organizationId, activeDomainId],
    enabled: Boolean(organizationId && activeDomainId),
    queryFn: () => getDomain({ data: { organizationId: organizationId!, domainId: activeDomainId! } }),
  })

  const detail = detailQuery.data

  async function handleAdd(event: FormEvent) {
    event.preventDefault()
    if (!organizationId) return
    setBusy(true)
    try {
      const created = await createDomain({ data: { organizationId, domain: { name: domainName.trim() } } })
      void queryClient.invalidateQueries({ queryKey: ['domains', organizationId] })
      setSelectedId(created.id)
      setDomainName('')
      setAddOpen(false)
      notify(t('common.savedSuccessfully'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  async function handleVerify() {
    if (!organizationId || !detail) return
    setBusy(true)
    try {
      await verifyDomain({ data: { organizationId, domainId: detail.id } })
      void queryClient.invalidateQueries({ queryKey: ['domains', organizationId] })
      void queryClient.invalidateQueries({ queryKey: ['domain-detail', organizationId, detail.id] })
      notify(t('common.savedSuccessfully'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  async function handleDetectZone() {
    if (!organizationId || !detail) return
    setBusy(true)
    try {
      const zone = await detectCloudflareZone({ data: { organizationId, domainId: detail.id } })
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
    <div className="mx-auto max-w-6xl px-4 sm:px-6 py-6 space-y-6" data-route="domains">
      <PageHeader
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
        <Skeleton className="h-64 w-full" />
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
        <div className="grid gap-6 lg:grid-cols-12 items-start">
          {/* Domain List */}
          <Card className="lg:col-span-4 py-2 gap-0">
            <div className="divide-y">
              {domains.map((d) => (
                <button
                  key={d.id}
                  type="button"
                  onClick={() => setSelectedId(d.id)}
                  className={`w-full flex items-center justify-between gap-2 px-4 py-3 text-left transition-colors cursor-pointer ${
                    d.id === activeDomainId ? 'bg-accent' : 'hover:bg-muted/40'
                  }`}
                >
                  <span className="font-mono text-sm truncate">{d.name}</span>
                  <Badge variant={d.status === 'verified' ? 'success' : d.status === 'failed' ? 'destructive' : 'secondary'}>
                    {t(`common.${d.status}`)}
                  </Badge>
                </button>
              ))}
            </div>
          </Card>

          {/* Domain Details */}
          {detail && (
            <div className="lg:col-span-8 space-y-5">
              <Card>
                <CardHeader className="flex-row flex-wrap items-start justify-between gap-3 space-y-0">
                  <div>
                    <div className="flex items-center gap-2">
                      <CardTitle className="text-base font-mono">{detail.name}</CardTitle>
                      <Badge variant={detail.status === 'verified' ? 'success' : detail.status === 'failed' ? 'destructive' : 'secondary'}>
                        {t(`common.${detail.status}`)}
                      </Badge>
                    </div>
                    {detail.lastVerifiedAt && (
                      <CardDescription className="mt-1">
                        {t('domains.verifiedAt', {
                          time: `${formatDate(new Date(detail.lastVerifiedAt), locale, timezone)} ${formatTime(new Date(detail.lastVerifiedAt), locale, timezone)}`,
                        })}
                      </CardDescription>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <Button variant="outline" size="sm" onClick={handleVerify} disabled={busy}>
                      <RefreshCw className={`size-3.5 ${busy ? 'animate-spin' : ''}`} />
                      <span>{busy ? t('domains.verifying') : t('domains.verifyDns')}</span>
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      onClick={async () => {
                        if (!organizationId || !window.confirm(t('domains.deleteConfirm', { name: detail.name }))) return
                        await deleteDomain({ data: { organizationId, domainId: detail.id } })
                        setSelectedId(null)
                        void queryClient.invalidateQueries({ queryKey: ['domains', organizationId] })
                        notify(t('common.deletedSuccessfully'), 'success')
                      }}
                    >
                      <Trash2 className="size-4 text-destructive" />
                    </Button>
                  </div>
                </CardHeader>

                <CardContent className="space-y-4">
                  <p className="text-xs font-medium text-muted-foreground">{t('domains.dnsRecords')}</p>
                  <Table>
                    <TableHeader>
                      <TableRow>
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
                            <Badge variant="outline" className="font-mono text-[11px]">
                              {rec.type}
                            </Badge>
                          </TableCell>
                          <TableCell className="font-mono text-xs break-all">{rec.name}</TableCell>
                          <TableCell className="font-mono text-xs break-all max-w-xs">{rec.value}</TableCell>
                          <TableCell>
                            <Badge variant={rec.status === 'verified' ? 'success' : rec.status === 'failed' ? 'destructive' : 'secondary'}>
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
                </CardContent>
              </Card>

              {/* Cloudflare DNS Assistant */}
              <Card>
                <CardHeader>
                  <div className="flex items-center gap-2">
                    <Cloud className="size-4 text-muted-foreground" />
                    <CardTitle>{t('domains.cloudflareTitle')}</CardTitle>
                  </div>
                  <CardDescription>{t('domains.cloudflareHint')}</CardDescription>
                </CardHeader>
                <CardContent className="space-y-3">
                  {detail.status !== 'verified' ? (
                    <Alert>
                      <AlertDescription>{t('domains.verifyBeforeCloudflare')}</AlertDescription>
                    </Alert>
                  ) : (
                    <div className="flex flex-wrap items-center gap-2">
                      <Button variant="outline" size="sm" onClick={handleDetectZone} disabled={busy}>
                        {t('domains.detectZone')}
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
                </CardContent>
              </Card>
            </div>
          )}
        </div>
      )}

      {/* Add Domain Dialog */}
      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('domains.addDomain')}</DialogTitle>
            <DialogDescription>{t('domains.subtitle')}</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleAdd} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="domain-name">{t('domains.domainName')}</Label>
              <Input
                id="domain-name"
                value={domainName}
                onChange={(e) => setDomainName(e.target.value)}
                placeholder={t('domains.domainPlaceholder')}
                required
              />
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setAddOpen(false)}>
                {t('common.cancel')}
              </Button>
              <Button type="submit" disabled={busy}>
                {busy ? t('common.creating') : t('common.add')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* DNS Diff Preview & Explicit MX/SPF Overwrite Confirmation Dialog */}
      <Dialog open={previewOpen} onOpenChange={setPreviewOpen}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{t('domains.dnsDiffTitle')}</DialogTitle>
            <DialogDescription>{detail?.name}</DialogDescription>
          </DialogHeader>
          {preview && (
            <div className="space-y-4">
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
                <div className="divide-y rounded-md border">
                  {preview.changes.map((change, idx) => (
                    <div key={idx} className="px-3 py-2.5 text-xs space-y-1">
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
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setPreviewOpen(false)}>
              {t('common.cancel')}
            </Button>
            {preview && preview.changes.length > 0 && (
              <Button
                variant={preview.requiresConfirmation ? 'destructive' : 'default'}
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
