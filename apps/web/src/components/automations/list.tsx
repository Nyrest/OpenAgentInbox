import { decisionConditions } from '@openagentinbox/core/automation-input'
import { arrayMove } from '@dnd-kit/sortable'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { ArrowDown, ArrowUp, Copy, Ellipsis, FileText, Mail, Pencil, Plus, Reply, Trash2, Workflow } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { EmptyState, PageHeader } from '@/components/page-header'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { useToast } from '@/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { usePreferences } from '@/lib/preferences'
import { automationOptions, useAutomationAccess, type AutomationRow } from '@/lib/queries/automations'
import { inboxesOptions } from '@/lib/queries/mail'
import { useWorkspace } from '@/lib/workspace'
import { deleteAutomation, reorderAutomations, updateAutomation } from '@/server/automations.functions'
import { conditionLabel, relative, summary, templates } from './model'
import { Sortable } from './sortable'

function Hint({ text, children }: { text: string; children: ReactNode }) {
  return <Tooltip><TooltipTrigger asChild>{children}</TooltipTrigger><TooltipContent className="break-words">{text}</TooltipContent></Tooltip>
}

function RuleSummary({ row, text }: { row: AutomationRow; text: string }) {
  const { t } = useTranslation()
  const { locale } = usePreferences()
  const parts: ReactNode[] = []
  let offset = 0
  for (const condition of decisionConditions(row.trigger)) {
    const label = conditionLabel(condition, t, locale)
    const index = text.indexOf(label, offset)
    if (index === -1) continue
    parts.push(text.slice(offset, index), <Badge key={index} variant="secondary" className="max-w-full align-middle">
      <span className="truncate">{label}</span>
    </Badge>)
    offset = index + label.length
  }
  return <>{parts}{text.slice(offset)}</>
}

export function InboxAutomations({ rows, inboxId }: { rows: AutomationRow[]; inboxId: string }) {
  const access = useAutomationAccess()
  const { t } = useTranslation()
  const { locale } = usePreferences()
  return <>
    <div className="divide-y">
      {!rows.length && <p className="py-3 text-sm text-muted-foreground">{t('automations.empty')}</p>}
      {rows.map(row => <div key={row.id} className="flex items-center gap-3 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2 text-sm font-medium"><Link to="/automations/$id" params={{ id: row.id }} className="truncate hover:underline">{row.name}</Link>{!row.inboxIds && <Badge>{t('automations.all')}</Badge>}</div>
          <p className="mt-1 text-xs text-muted-foreground break-words"><RuleSummary row={row} text={summary(row, t, locale)} /></p>
        </div>
        {access.canEdit(row) && <Button asChild variant="outline" size="sm"><Link to="/automations/$id" params={{ id: row.id }}>{t('common.edit')}</Link></Button>}
      </div>)}
    </div>
    <div className="flex flex-wrap gap-2">
      {access.managesInbox(inboxId) && <Button asChild size="sm"><Link to="/automations/new" search={{ inboxId }}><Plus />{t('automations.forInbox')}</Link></Button>}
      <Button asChild size="sm" variant="ghost"><Link to="/automations">{t('automations.manage')}</Link></Button>
    </div>
  </>
}

export function Automations() {
  const { organizationId } = useWorkspace()
  const { t } = useTranslation()
  if (!organizationId) return <p>{t('automations.noWorkspace')}</p>
  return <List organizationId={organizationId} />
}

type Change = { kind: 'order'; rows: AutomationRow[] } | { kind: 'enable'; id: string; enabled: boolean } | { kind: 'delete'; id: string }

function List({ organizationId }: { organizationId: string }) {
  const access = useAutomationAccess()
  const { t } = useTranslation()
  const { locale } = usePreferences()
  const { notify } = useToast()
  const client = useQueryClient()
  const [selectedInbox, setInbox] = useState<string>()
  const [remove, setRemove] = useState<AutomationRow>()
  const inboxes = useQuery(inboxesOptions(organizationId)).data ?? []
  const workspace = useQuery(automationOptions(organizationId))
  const inboxId = workspace.data?.length === 0 ? undefined : selectedInbox
  const options = automationOptions(organizationId, inboxId)
  const filtered = useQuery({ ...options, enabled: !!inboxId })
  const query = inboxId ? filtered : workspace
  const rows = query.data ?? []
  const editable = rows.filter(access.canEdit)
  const mutation = useMutation({
    mutationFn: async (change: Change) => {
      if (change.kind === 'order') await reorderAutomations({ data: { organizationId, ids: change.rows.map(a => a.id) } })
      else if (change.kind === 'enable') await updateAutomation({ data: { organizationId, id: change.id, changes: { enabled: change.enabled } } })
      else await deleteAutomation({ data: { organizationId, id: change.id } })
    },
    onMutate: async change => {
      const queryKey = options.queryKey
      await client.cancelQueries({ queryKey })
      const before = client.getQueryData(queryKey)
      if (change.kind === 'order') {
        // The service swaps only submitted positions. Keep read-only slots fixed.
        const ids = new Set(change.rows.map(row => row.id))
        let next = 0
        client.setQueryData(queryKey, before?.map(row => ids.has(row.id) ? change.rows[next++]! : row))
      }
      if (change.kind === 'enable') client.setQueryData(queryKey, before?.map(a => a.id === change.id ? { ...a, enabled: change.enabled } : a))
      return { before, queryKey }
    },
    onError: (error, __, context) => {
      if (context) client.setQueryData(context.queryKey, context.before)
      notify(t(error.message === 'decision_model_missing' ? 'automations.ai.missing' : 'common.unexpectedError'), 'error')
    },
    onSettled: () => client.invalidateQueries({ queryKey: ['automations', organizationId] }),
  })
  const disabled = mutation.isPending
  const move = (rows: AutomationRow[]) => mutation.mutate({ kind: 'order', rows })
  const canCreate = inboxId ? access.managesInbox(inboxId) : access.canCreate
  const create = canCreate && <Button asChild><Link to="/automations/new" search={{ inboxId }}><Plus />{t('automations.new')}</Link></Button>
  return <div className="workspace-page">
    <PageHeader icon={Workflow} title={t('automations.title')} description={t('automations.description')} actions={create} />
    {!!workspace.data?.length && <div className="flex flex-wrap items-center justify-between gap-3">
      <p className="text-sm text-muted-foreground">{t('automations.order')}</p>
      <Select value={inboxId ?? 'all'} onValueChange={v => setInbox(v === 'all' ? undefined : v)}>
        <SelectTrigger aria-label={t('automations.filter')} className="w-full sm:w-64"><SelectValue /></SelectTrigger>
        <SelectContent>{[<SelectItem key="all" value="all">{t('automations.all')}</SelectItem>,
          ...inboxes.map(i => <SelectItem key={i.id} value={i.id}>{i.email}</SelectItem>)]}</SelectContent>
      </Select>
    </div>}
    {query.isLoading ? <Skeleton className="h-48" /> : query.isError ? <p role="alert">{t('common.unexpectedError')}</p> : !rows.length && inboxId ?
      <EmptyState icon={Workflow} title={t('automations.emptyInbox')} action={create} />
      : !rows.length ? <>
      <EmptyState icon={Workflow} title={t('automations.empty')} description={canCreate ? t('automations.start') : undefined} action={create} />
      {canCreate && <div className="grid gap-3 sm:grid-cols-3">
        {templates.map(template => {
          const Icon = { newsletters: Mail, invoices: FileText, away: Reply }[template]
          return <Link key={template} to="/automations/new" search={{ template, inboxId }}>
            <Card className="h-full px-5 gap-2 hover:border-primary/50">
              <div className="flex items-center gap-2 font-medium text-sm"><Icon className="size-4 text-muted-foreground" />{t(`automations.${template}`)}</div>
              <p className="text-xs text-muted-foreground">{t(template === 'newsletters' ? 'automations.newsletterHint' : template === 'invoices' ? 'automations.invoiceHint' : 'automations.awayHint')}</p>
            </Card>
          </Link>
        })}
      </div>}
    </> : <div className="space-y-3">
      <Sortable items={rows} label={a => a.name} move={move} disabled={disabled} canMove={access.canEdit}>
        {(row, handle) => {
          const index = editable.indexOf(row)
          const canEdit = index >= 0
          const { id, name, matchedCount: count, lastMatchedAt } = row
          const matches = count === 0 ? t('automations.noMatches') : t('automations.matches', { count })
          const description = summary(row, t, locale)
          const scope = inboxes.filter(i => !row.inboxIds || row.inboxIds.includes(i.id)).map(i => i.email)
          return <Card className="flex-row items-start sm:items-center gap-2 sm:gap-4 px-2 sm:px-4 py-4">
            {handle}
            {canEdit && <Switch className="mt-1 sm:mt-0" disabled={disabled} checked={row.enabled} aria-label={t('automations.enabled', { name })}
              onCheckedChange={enabled => mutation.mutate({ kind: 'enable', id, enabled })} />}
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <Link to="/automations/$id" params={{ id }} className="truncate text-sm font-semibold hover:underline">{name}</Link>
                {!canEdit && <Badge variant="outline">{t(row.enabled ? 'common.enabled' : 'common.disabled')}</Badge>}
                <Hint text={new Intl.ListFormat(locale).format(scope)}><Badge variant="secondary" tabIndex={0}>{row.inboxIds ? t('automations.scope', { count: row.inboxIds.length }) : t('automations.all')}</Badge></Hint>
                {row.stopProcessing && <Badge variant="outline">{t('automations.stop')}</Badge>}
              </div>
              <Hint text={description}><p tabIndex={0} className="truncate text-sm text-muted-foreground"><RuleSummary row={row} text={description} /></p></Hint>
              <p className="text-xs text-muted-foreground">{count > 0 && lastMatchedAt ? t('automations.last', { matches, time: relative(lastMatchedAt, locale) }) : matches}</p>
            </div>
            {canEdit && <DropdownMenu>
              <DropdownMenuTrigger asChild><Button variant="ghost" size="icon-sm" disabled={disabled} aria-label={t('automations.more')}><Ellipsis /></Button></DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem asChild><Link to="/automations/$id" params={{ id }}><Pencil />{t('common.edit')}</Link></DropdownMenuItem>
                <DropdownMenuItem asChild><Link to="/automations/new" search={{ duplicate: id }}><Copy />{t('automations.duplicate')}</Link></DropdownMenuItem>
                <DropdownMenuItem disabled={!index} onSelect={() => move(arrayMove(editable, index, index - 1))}><ArrowUp />{t('automations.up')}</DropdownMenuItem>
                <DropdownMenuItem disabled={index === editable.length - 1} onSelect={() => move(arrayMove(editable, index, index + 1))}><ArrowDown />{t('automations.down')}</DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem className="text-destructive" onSelect={() => setRemove(row)}><Trash2 />{t('common.delete')}</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>}
          </Card>
        }}
      </Sortable>
    </div>}
    <Dialog open={!!remove} onOpenChange={open => { if (!open) setRemove(undefined) }}>
      <DialogContent aria-describedby={undefined}>
        <DialogHeader><DialogTitle>{t('automations.confirm', { name: remove?.name ?? '' })}</DialogTitle></DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => setRemove(undefined)}>{t('common.cancel')}</Button>
          <Button variant="destructive" onClick={() => { if (remove) mutation.mutate({ kind: 'delete', id: remove.id }); setRemove(undefined) }}>{t('common.delete')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div>
}
