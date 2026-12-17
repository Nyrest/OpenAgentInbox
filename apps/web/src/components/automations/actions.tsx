import { automationActionSchema, type AutomationAction } from '@openagentinbox/core/automation-input'
import { Archive, Ban, Forward, Mail, MailOpen, Plus, Reply, ShieldAlert, Star, Tag, Tags, Trash2, X } from 'lucide-react'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { action, type ActionType } from './model'
import { Sortable } from './sortable'
import { errorClass } from './conditions'

const icons = { addLabels: Tag, removeLabels: Tags, markRead: MailOpen, star: Star, archive: Archive, moveToTrash: Trash2, markSpam: ShieldAlert, forward: Forward, autoReply: Reply, drop: Ban }
const types = Object.keys(icons) as ActionType[]

export function unavailable(actions: AutomationAction[], type: ActionType, current?: AutomationAction) {
  return type !== 'forward' && type !== 'autoReply' && actions.some(a => a !== current && a.type === type)
}

function Chips({ values, update, labels }: { values: string[]; update: (values: string[]) => void; labels?: string[] }) {
  const { t } = useTranslation()
  const list = useId()
  // Keep uncommitted input in the draft so validation and the navigation guard see it.
  const [editing, setEditing] = useState(false)
  const chips = editing ? values.slice(0, -1) : values
  const current = editing ? values.at(-1) ?? '' : ''
  const placeholder = t(labels ? 'automations.label' : 'automations.address')
  function commit(text: string) {
    const parts = (labels ? [text] : text.split(/[,;\s]+/)).map(v => v.trim()).filter(Boolean)
    update([...new Set([...chips, ...parts])])
    setEditing(false)
  }
  return <div className="flex flex-wrap gap-1.5 items-center rounded-xl border border-input px-2 py-1 min-h-9">
    {chips.map((v, i) => <button type="button" key={i} className="flex max-w-full items-center gap-1 rounded-md bg-muted px-2 py-1 text-xs" title={t('common.remove')}
      onClick={() => update(values.filter((_, j) => i !== j))}><span className="truncate">{v}</span><X className="size-3 shrink-0" /></button>)}
    {chips.length < 10 && <input list={labels ? list : undefined} className="flex-1 min-w-24 w-24 text-sm px-1 py-0.5" value={current} aria-label={placeholder} placeholder={placeholder}
      onChange={e => {
        const text = e.target.value
        if (!labels && /[,;\s]/.test(text)) return commit(text)
        setEditing(Boolean(text))
        update(text ? [...chips, text] : chips)
      }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing) return
        if (e.key === 'Enter') { e.preventDefault(); commit(current) }
        if (e.key === 'Backspace' && !current) update(chips.slice(0, -1))
      }} onBlur={() => { if (editing) commit(current) }} />}
    {labels && <datalist id={list}>{labels.filter(v => !chips.includes(v)).map(v => <option key={v} value={v} />)}</datalist>}
  </div>
}

function Parameters({ item, update, labels }: { item: AutomationAction; update: (a: AutomationAction) => void; labels: string[] }) {
  const { t } = useTranslation()
  const issues = automationActionSchema.safeParse(item).error?.issues
  if (item.type === 'drop') return <p className={errorClass}>{t('automations.warning')}</p>
  if ('labelNames' in item || item.type === 'forward') return <div className="space-y-1">
    {'labelNames' in item
      ? <Chips values={item.labelNames} labels={labels} update={labelNames => update({ ...item, labelNames })} />
      : <Chips values={item.to} update={to => update({ ...item, to })} />}
    {issues && <p className={errorClass}>{t('labelNames' in item ? 'automations.badLabel' : 'automations.badAddress')}</p>}
  </div>
  if (item.type === 'autoReply') return <div className="space-y-2">
    <Input value={item.subject ?? ''} aria-label={t('automations.fields.subject')} placeholder={t('automations.fields.subject')} onChange={e => update({ ...item, subject: e.target.value })} />
    {issues?.some(i => i.path[0] === 'subject') && <p className={errorClass}>{t('automations.invalid')}</p>}
    <Textarea value={item.text} aria-label={t('automations.reply')} placeholder={t('automations.placeholder')} onChange={e => update({ ...item, text: e.target.value })} />
    {issues?.some(i => i.path[0] === 'text') && <p className={errorClass}>{t('automations.badReply')}</p>}
  </div>
  return null
}

export function Actions({ items, change, labels }: { items: AutomationAction[]; change: (a: AutomationAction[]) => void; labels: string[] }) {
  const { t } = useTranslation()
  const [confirm, setConfirm] = useState(false)
  function choose(type: ActionType, item?: AutomationAction) {
    if (type === 'drop') return setConfirm(true)
    change(item ? items.map(a => a === item ? action(type, item.id) : a) : [...items, action(type)])
  }
  return <div className="space-y-3">
    <Sortable items={items} label={a => t(`automations.actions.${a.type}`)} move={change}>
      {(item, handle) => <div className="flex items-start gap-1 sm:gap-2">
        {handle}
        <div className="grid min-w-0 flex-1 items-start gap-2 md:grid-cols-[12rem_1fr]">
          <Select value={item.type} onValueChange={v => choose(v as ActionType, item)}>
            <SelectTrigger aria-label={t('automations.action')}><SelectValue /></SelectTrigger>
            <SelectContent>{types.map(type => {
              const legacy = type === item.type && 'value' in item && item.value === false
              const Icon = legacy && type === 'markRead' ? Mail : icons[type]
              return <SelectItem key={type} value={type} disabled={unavailable(items, type, item)}>
                <span className="flex gap-2 items-center"><Icon className="size-4" />{legacy ? t(type === 'archive' ? 'automations.unarchive' : 'automations.unread') : t(`automations.actions.${type}`)}</span>
              </SelectItem>
            })}</SelectContent>
          </Select>
          <Parameters key={item.type} item={item} labels={labels} update={next => change(items.map(a => a === item ? next : a))} />
        </div>
        <Button variant="ghost" size="icon-sm" aria-label={t('common.remove')} onClick={() => change(items.filter(a => a !== item))}><X /></Button>
      </div>}
    </Sortable>
    {!items.length && <p className={errorClass}>{t('automations.emptyActions')}</p>}
    <DropdownMenu>
      <DropdownMenuTrigger asChild><Button variant="outline" size="sm" disabled={items.length >= 20 || items.some(a => a.type === 'drop')}><Plus />{t('automations.addAction')}</Button></DropdownMenuTrigger>
      <DropdownMenuContent align="start">{types.map(type => {
        const Icon = icons[type]
        return <DropdownMenuItem key={type} disabled={unavailable(items, type)} onSelect={() => choose(type)}><Icon />{t(`automations.actions.${type}`)}</DropdownMenuItem>
      })}</DropdownMenuContent>
    </DropdownMenu>
    <Dialog open={confirm} onOpenChange={setConfirm}>
      <DialogContent><DialogHeader><DialogTitle>{t('automations.dropTitle')}</DialogTitle><DialogDescription>{t('automations.warning')}</DialogDescription></DialogHeader>
        <DialogFooter><Button variant="outline" onClick={() => setConfirm(false)}>{t('common.cancel')}</Button>
          <Button variant="destructive" onClick={() => { change([action('drop')]); setConfirm(false) }}>{t('automations.actions.drop')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div>
}
