import { automationSchema, decisionConditions, type AutomationDraft, type Condition, type Group } from '@openagentinbox/core/automation-input'
import { formatDate } from '@openagentinbox/i18n'
import { useForm, useStore } from '@tanstack/react-form'
import { useInfiniteQuery, useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useBlocker, useNavigate } from '@tanstack/react-router'
import { ChevronDown, Play, Workflow } from 'lucide-react'
import { Popover } from 'radix-ui'
import { useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { PageHeader } from '@/components/page-header'
import { PagePending } from '@/components/page-pending'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardTitle } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Switch } from '@/components/ui/switch'
import { useToast } from '@/components/ui/toast'
import { usePreferences } from '@/lib/preferences'
import { useAutomationAccess } from '@/lib/queries/automations'
import { labelsOptions } from '@/lib/queries/inbox'
import { inboxesOptions } from '@/lib/queries/mail'
import { canManage } from '@/lib/queries/session'
import { useWorkspace } from '@/lib/workspace'
import { createAutomation, getAutomation, hasDecisionModel, listAutomationRuns, previewAutomation, updateAutomation } from '@/server/automations.functions'
import { Actions } from './actions'
import { Conditions, errorClass } from './conditions'
import { actionLabel, conditionLabel, draft, group, triggerLabel, type Template } from './model'

type Props = { id?: string; duplicate?: string; template?: Template; inboxId?: string }
type Inbox = { id: string; email: string }

export function AutomationEditor({ id, duplicate, template, inboxId }: Props) {
  const { organizationId } = useWorkspace()
  const { t } = useTranslation()
  const source = id ?? duplicate
  const access = useAutomationAccess()
  const inboxes = useQuery(inboxesOptions(organizationId))
  const existing = useQuery({
    queryKey: ['automations', organizationId, 'item', source],
    enabled: Boolean(source && organizationId),
    queryFn: () => getAutomation({ data: { organizationId: organizationId!, id: source! } }),
  })
  if (!organizationId) return <p>{t('automations.noWorkspace')}</p>
  if (existing.isError || inboxes.isError) return <p role="alert">{t('common.unexpectedError')}</p>
  if (access.loading || (source && !existing.data) || !inboxes.data) return <PagePending />
  if (existing.data && !access.canEdit(existing.data)) {
    const { name, enabled, inboxIds, actions, trigger, stopProcessing } = existing.data
    return <ReadOnlyAutomation id={source!} organizationId={organizationId} inboxes={inboxes.data}
      value={{ name, enabled, inboxIds, actions, trigger, stopProcessing }} />
  }
  if (!access.canCreate) return <div className="workspace-page">
    <PageHeader title={t('automations.title')} description={t('common.notAvailable')} />
    <Button asChild variant="outline"><Link to="/automations">{t('common.close')}</Link></Button>
  </div>
  const initial = () => {
    if (!existing.data) return draft(t, inboxId, template)
    const { name, enabled, inboxIds, actions, trigger, stopProcessing } = existing.data
    return { name: id ? name : t('automations.copy', { name }), enabled, inboxIds, actions, trigger, stopProcessing }
  }
  return <Form key={JSON.stringify([organizationId, source, template, inboxId])} organizationId={organizationId} id={id} initial={initial} inboxes={inboxes.data.filter(i => access.managesInbox(i.id))} />
}

function ReadOnlyAutomation({ id, organizationId, value, inboxes }: {
  id: string;
  organizationId: string; value: AutomationDraft; inboxes: Inbox[]
}) {
  const { t } = useTranslation()
  const { locale } = usePreferences()
  const list = new Intl.ListFormat(locale)
  const scope = inboxes.filter(i => value.inboxIds?.includes(i.id)).map(i => i.email)
  return <div className="workspace-page max-w-5xl mx-auto text-sm wrap-anywhere">
    <PageHeader icon={Workflow} title={value.name} badge={<Badge>{t(value.enabled ? 'common.enabled' : 'common.disabled')}</Badge>}
      actions={<Button asChild variant="outline"><Link to="/automations">{t('common.close')}</Link></Button>} />
    <Card className="px-4 sm:px-6">
      <CardTitle>{t('automations.when')}</CardTitle>
      <p className="text-muted-foreground">{value.inboxIds ? list.format(scope) : t('automations.all')}</p>
      <p className="whitespace-pre-wrap">{triggerLabel(value.trigger, t, locale)}</p>
    </Card>
    <Card className="px-4 sm:px-6">
      <CardTitle>{t('automations.then')}</CardTitle>
      <ol className="list-decimal pl-5 space-y-3">
        {value.actions.map(a => <li key={a.id}>
          {actionLabel(a, t, list)}
          {a.type === 'autoReply' && <div className="mt-2 space-y-1 rounded-xl bg-muted p-3">
            {a.subject && <p className="font-medium">{a.subject}</p>}
            <p className="whitespace-pre-wrap">{a.text}</p>
          </div>}
          {a.type === 'drop' && <p className={errorClass}>{t('automations.warning')}</p>}
        </li>)}
      </ol>
      <p>{t('automations.stop')} <Badge variant="secondary">{t(value.stopProcessing ? 'common.enabled' : 'common.disabled')}</Badge></p>
    </Card>
    <Preview organizationId={organizationId} value={value} valid />
    <RunHistory organizationId={organizationId} id={id} />
  </div>
}

function Scope({ inboxes, ids, change, global }: {
  inboxes: Inbox[]; ids: string[] | null; change: (ids: string[] | null) => void; global: boolean
}) {
  const { t } = useTranslation()
  const [query, setQuery] = useState('')
  const selected = inboxes.filter(i => ids?.includes(i.id))
  return <div className="flex items-center gap-3 text-sm min-w-0">
    {t('automations.in')}
    <Popover.Root onOpenChange={open => { if (!open) setQuery('') }}>
      <Popover.Trigger asChild><Button variant="outline" role="combobox" aria-label={t('automations.choose')} className="min-w-0 max-w-full shrink">
        <span className="truncate">{!ids ? t('automations.all') : selected.length === 1 ? selected[0]?.email : t('automations.scope', { count: ids.length })}</span><ChevronDown />
      </Button></Popover.Trigger>
      <Popover.Portal><Popover.Content align="start" sideOffset={6} collisionPadding={12} className="z-50 w-80 max-w-[90vw] rounded-xl border bg-popover p-2 popover-elevated text-sm">
        <Input placeholder={t('automations.search')} aria-label={t('automations.search')} value={query} onChange={e => setQuery(e.target.value)} />
        <div className="mt-1 max-h-60 overflow-auto">
          {global && <label className="flex gap-2 p-2 items-center"><Checkbox checked={!ids} onCheckedChange={() => change(null)} />{t('automations.all')}</label>}
          {inboxes.filter(i => i.email.toLowerCase().includes(query.toLowerCase())).map(i =>
            <label key={i.id} className="flex gap-2 p-2 items-center hover:bg-muted rounded-lg">
              <Checkbox checked={ids?.includes(i.id) ?? false} onCheckedChange={checked => {
                const next = checked ? [...(ids ?? []), i.id] : ids?.filter(v => v !== i.id)
                change(next?.length ? next : null)
              }} /><span className="truncate">{i.email}</span>
            </label>)}
        </div>
      </Popover.Content></Popover.Portal>
    </Popover.Root>
  </div>
}

function Form({ organizationId, id, initial, inboxes }: { organizationId: string; id?: string; initial: () => AutomationDraft; inboxes: Inbox[] }) {
  const { t } = useTranslation()
  const { activeOrganization, isPlatformAdmin } = useWorkspace()
  const decision = useQuery({ queryKey: ['decision-available', organizationId], queryFn: () => hasDecisionModel({ data: { organizationId } }) })
  const client = useQueryClient()
  const navigate = useNavigate()
  const { notify } = useToast()
  // Keep the recursive tree outside TanStack Form's field-path enumeration.
  const [{ trigger: original, ...defaults }] = useState(initial)
  const [trigger, setTrigger] = useState(original)
  const saved = useRef(false)
  const form = useForm({
    defaultValues: defaults,
    onSubmit: async ({ value }) => {
      const automation = automationSchema.parse({ ...value, trigger })
      try {
        if (id) await updateAutomation({ data: { organizationId, id, changes: automation } })
        else await createAutomation({ data: { organizationId, automation } })
        saved.current = true
        await client.invalidateQueries({ queryKey: ['automations', organizationId] })
        notify(t('common.savedSuccessfully'), 'success')
        await navigate({ to: '/automations' })
      } catch (error) {
        if (error instanceof Error && error.message === 'decision_model_missing') {
          void decision.refetch()
          notify(t('automations.ai.missing'), 'error')
        } else notify(t('common.unexpectedError'), 'error')
      }
    },
  })
  const fields = useStore(form.store, state => state.values)
  const value = useMemo(() => ({ ...fields, trigger }), [fields, trigger])
  const busy = useStore(form.store, state => state.isSubmitting)
  const dirty = useStore(form.store, state => state.isDirty) || trigger !== original
  useBlocker({ shouldBlockFn: () => dirty && !saved.current && !window.confirm(t('automations.leave')), enableBeforeUnload: () => dirty && !saved.current })
  const labels = useQueries({ queries: inboxes.map(i => ({ ...labelsOptions(i.id), enabled: value.actions.some(a => 'labelNames' in a) })) })
  const parsed = automationSchema.safeParse(value)
  const invalidName = parsed.error?.issues.some(issue => issue.path[0] === 'name')
  const restricted = !canManage(activeOrganization) && !value.inboxIds
  const scopeExists = !value.inboxIds || value.inboxIds.every(id => inboxes.some(i => i.id === id))
  const count = decisionConditions(trigger).length
  const missing = count > 0 && value.enabled !== false && !decision.data
  const valid = !missing && count <= 5 && parsed.success && scopeExists && !restricted && activeOrganization?.role !== 'viewer'
  const previous = useRef<Group | null>(null)
  const conditional = value.trigger.match === 'conditions'
  return <form className="workspace-page max-w-5xl mx-auto" noValidate onSubmit={e => { e.preventDefault(); if (valid) void form.handleSubmit() }}>
    <PageHeader icon={Workflow} title={t(id ? 'automations.edit' : 'automations.new')} />
    <fieldset disabled={busy} className="min-w-0 space-y-4">
      <form.Field name="name">{field => <div className="space-y-2">
        <Label htmlFor="automation-name">{t('automations.name')}</Label>
        <Input id="automation-name" value={field.state.value} onBlur={field.handleBlur} onChange={e => field.handleChange(e.target.value)} />
        {invalidName && <p className={errorClass}>{t('automations.badName')}</p>}
      </div>}</form.Field>
      <Card className="px-4 sm:px-6">
        <CardTitle>{t('automations.when')}</CardTitle>
        <Scope inboxes={inboxes} ids={value.inboxIds} change={ids => form.setFieldValue('inboxIds', ids)} global={canManage(activeOrganization)} />
        {!scopeExists && <p className={errorClass}>{t('automations.invalid')}</p>}
        {restricted && <p className={errorClass}>{t('automations.restricted')}</p>}
        <RadioGroup name="match" value={conditional ? 'conditions' : 'all'} className="flex flex-wrap gap-x-6 gap-y-2 text-sm"
          onValueChange={(match) => {
            if (match === 'conditions') return setTrigger({ match: 'conditions', root: previous.current ?? group() })
            if (value.trigger.match === 'conditions') previous.current = value.trigger.root
            setTrigger({ match: 'all' })
          }}>
          <label className="flex cursor-pointer items-center gap-2"><RadioGroupItem value="all" />{t('automations.incoming')}</label>
          <label className="flex cursor-pointer items-center gap-2"><RadioGroupItem value="conditions" />{t('automations.conditional')}</label>
        </RadioGroup>
        {value.trigger.match === 'conditions' && <Conditions decisionAvailable={decision.data} isPlatformAdmin={isPlatformAdmin} node={value.trigger.root} change={root => setTrigger({ match: 'conditions', root })} />}
        {count > 0 && <p className="text-xs text-muted-foreground">{t('automations.ai.notice')}</p>}
        {missing && !decision.isLoading && <p className={errorClass}>{t(decision.isError ? 'common.unexpectedError' : 'automations.ai.missing')}</p>}
        {count > 5 ? <p className={errorClass}>{t('automations.ai.limit')}</p> : parsed.error?.issues.some(i => i.path.join('.') === 'trigger.root') && <p className={errorClass}>{t('automations.tooMany')}</p>}
      </Card>
      <Card className="px-4 sm:px-6">
        <CardTitle>{t('automations.then')}</CardTitle>
        <Actions items={value.actions} change={actions => form.setFieldValue('actions', actions)} labels={[...new Set(labels.flatMap(q => q.data?.map(l => l.name) ?? []))]} />
      </Card>
      <Card className="px-4 sm:px-6">
        <CardTitle>{t('automations.options')}</CardTitle>
        <Label className="flex items-center gap-3"><Switch checked={!!value.stopProcessing} onCheckedChange={v => form.setFieldValue('stopProcessing', v)} />{t('automations.skip')}</Label>
      </Card>
      <Preview organizationId={organizationId} value={value} valid={valid} />
    </fieldset>
    {id && <RunHistory organizationId={organizationId} id={id} />}
    <div className="sticky bottom-0 z-20 flex justify-end gap-2 border-t bg-background py-3">
      <Button asChild variant="outline"><Link to="/automations">{t('common.cancel')}</Link></Button>
      <Button type="submit" loading={busy} disabled={!valid}>{t('common.save')}</Button>
    </div>
  </form>
}

function Preview({ organizationId, value, valid }: { organizationId: string; value: AutomationDraft; valid: boolean }) {
  const { t } = useTranslation()
  const { locale, timezone } = usePreferences()
  const preview = useMutation({ mutationFn: (automation: AutomationDraft) => previewAutomation({ data: { organizationId, automation, limit: 50 } }) })
  const current = preview.variables === value
  const rows = current ? preview.data : undefined
  function describe(path: number[]) {
    if (value.trigger.match !== 'conditions') return
    let node: Group | Condition | undefined = value.trigger.root
    for (const index of path) node = node?.type === 'group' ? node.children[index] : undefined
    if (node?.type === 'condition') return conditionLabel(node, t, locale)
  }
  const result = (matched: boolean) => <Badge variant={matched ? 'success' : 'secondary'}>{t(matched ? 'automations.matched' : 'automations.missed')}</Badge>
  return <Card className="px-4 sm:px-6">
    <div className="flex flex-wrap items-center justify-between gap-2"><CardTitle>{t('automations.test')}</CardTitle>
      <Button variant="outline" size="sm" disabled={!valid} loading={preview.isPending} onClick={() => preview.mutate(value)}><Play />{t('automations.try')}</Button>
    </div>
    {current && preview.isError && <p className={errorClass}>{t('common.unexpectedError')}</p>}
    {rows && !rows.some(row => row.matched) && <p className="text-sm text-muted-foreground">{t('automations.none')}</p>}
    <div className="divide-y empty:hidden">{rows?.map(row => <details key={row.messageId} className="group py-3 text-sm">
      <summary className="flex items-center cursor-pointer gap-2">
        <ChevronDown className="size-4 shrink-0 group-open:rotate-180" />
        <span className="min-w-0 flex-1 grid gap-1 sm:grid-cols-3">
          <span className="truncate font-medium">{row.fromName || row.fromAddress}</span>
          <span className="truncate">{row.subject || t('inbox.noSubject')}</span>
          <span className="text-xs text-muted-foreground">{formatDate(row.createdAt, locale, timezone, { dateStyle: 'short', timeStyle: 'short' })}</span>
        </span>{result(row.matched)}
      </summary>
      <ul className="space-y-2 pl-6 pt-2 text-xs">
        {!row.conditions.length && <li>{t('automations.incoming')}</li>}
        {row.conditions.map(c => <li className="flex items-center justify-between gap-2" key={c.path.join('.')}><span className="min-w-0 wrap-anywhere">{describe(c.path)}</span>
          {c.notChecked ? <span className="shrink-0 text-muted-foreground">{t('automations.ai.notChecked')}</span>
            : c.unavailable ? <span className="text-muted-foreground">{t('automations.runs.decisionUnavailable')}</span>
            : c.probability != null ? <Badge variant={c.matched ? 'success' : 'secondary'}>{t('automations.ai.probability', {
              probability: c.probability.toLocaleString(locale, { style: 'percent' }),
            })}</Badge> : result(c.matched)}
        </li>)}
      </ul>
    </details>)}</div>
  </Card>
}

function RunHistory({ organizationId, id }: { organizationId: string; id: string }) {
  const { t } = useTranslation()
  const { locale, timezone } = usePreferences()
  const runs = useInfiniteQuery({
    queryKey: ['automations', organizationId, 'runs', id],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => listAutomationRuns({ data: { organizationId, id, cursor: pageParam, limit: 10 } }),
    getNextPageParam: page => page.nextCursor,
  })
  const rows = runs.data?.pages.flatMap(page => page.items)
  return <Card className="px-4 sm:px-6 text-sm">
    <CardTitle>{t('automations.runs.title')}</CardTitle>
    {runs.isLoading && <p>{t('common.loading')}</p>}
    {runs.isError && <p className={errorClass}>{t('common.unexpectedError')}</p>}
    {rows?.length === 0 && <p className="text-muted-foreground">{t('automations.runs.empty')}</p>}
    <ul className="divide-y empty:hidden">{rows?.map(run => <li key={run.id} className="flex flex-wrap justify-between gap-2 py-2">
      <span>{formatDate(run.createdAt, locale, timezone, { dateStyle: 'short', timeStyle: 'short' })}</span>
      {run.status === 'failed' ? <span className={errorClass}>{t(run.actionResults.some(a => a.error === 'decision_unavailable')
        ? 'automations.runs.decisionUnavailable' : 'common.failed')}</span> : <span>{t(`automations.runs.${run.status}`)}</span>}
    </li>)}</ul>
    {runs.hasNextPage && <Button variant="outline" size="sm" loading={runs.isFetchingNextPage} onClick={() => void runs.fetchNextPage()}>{t('inbox.loadMore')}</Button>}
  </Card>
}
