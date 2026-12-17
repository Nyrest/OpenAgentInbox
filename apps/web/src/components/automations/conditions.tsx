import { automationConditionSchema, automationFields, automationOperators, type Condition, type Group } from '@openagentinbox/core/automation-input'
import { Plus, X } from 'lucide-react'
import { Select as Primitive } from 'radix-ui'
import { useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { changeField, group } from './model'

const sections = {
  sender: ['from', 'replyTo'],
  recipients: ['to', 'cc', 'anyRecipient', 'deliveredTo', 'plusTag'],
  content: ['subject', 'body', 'header'],
  attachments: ['hasAttachments', 'attachmentName', 'attachmentType', 'attachmentCount'],
  message: ['size'],
} as const

export const errorClass = 'text-xs text-destructive'

function Value({ condition: c, change }: { condition: Condition; change: (c: Condition) => void }) {
  const { t } = useTranslation()
  const [unit, setUnit] = useState(typeof c.value === 'number' && c.value >= 1048576 ? 1048576 : 1024)
  const numeric = automationFields[c.field] === 'number'
  const size = c.field === 'size'
  const value = typeof c.value === 'number' ? c.value / (size ? unit : 1) : String(c.value ?? '')
  return <div className="flex min-w-0 gap-2">
    <Input type={numeric ? 'number' : 'text'} min={numeric ? 0 : undefined} step={size ? 'any' : undefined}
      aria-label={t('automations.value')} placeholder={t('automations.value')} value={value}
      onChange={e => change({ ...c, value: numeric ? (e.target.value ? e.target.valueAsNumber * (size ? unit : 1) : undefined) : e.target.value || undefined })} />
    {size && <Select value={String(unit)} onValueChange={v => {
      setUnit(Number(v))
      if (value !== '') change({ ...c, value: Number(value) * Number(v) })
    }}>
      <SelectTrigger className="w-20 shrink-0" aria-label={t('automations.unit')}><SelectValue /></SelectTrigger>
      <SelectContent><SelectItem value="1024">{t('automations.kb')}</SelectItem><SelectItem value="1048576">{t('automations.mb')}</SelectItem></SelectContent>
    </Select>}
  </div>
}

function ConditionRow({ condition: c, change }: { condition: Condition; change: (c: Condition) => void }) {
  const { t } = useTranslation()
  const kind = automationFields[c.field]
  const issues = automationConditionSchema.safeParse(c).error?.issues
  const error = issues?.find(i => i.path[0] === 'value')
  return <div className="flex flex-1 flex-col min-w-0 gap-2 lg:flex-row lg:flex-wrap lg:items-start">
    <Select value={c.field} onValueChange={v => change(changeField(c, v as Condition['field']))}>
      <SelectTrigger aria-label={t('automations.field')} className="lg:w-48"><SelectValue /></SelectTrigger>
      <SelectContent>{Object.entries(sections).map(([section, fields]) => <SelectGroup key={section}>
        <Primitive.Label className="px-3 py-2 text-xs font-medium text-muted-foreground">{t(`automations.groups.${section as keyof typeof sections}`)}</Primitive.Label>
        {fields.map(field => <SelectItem key={field} value={field}>{t(`automations.fields.${field}`)}</SelectItem>)}
      </SelectGroup>)}</SelectContent>
    </Select>
    <Select value={c.operator} onValueChange={v => change(changeField(c, c.field, v as Condition['operator']))}>
      <SelectTrigger aria-label={t('automations.operator')} className="lg:w-48"><SelectValue /></SelectTrigger>
      <SelectContent>{automationOperators[kind].map(op => <SelectItem key={op} value={op}>{t(`automations.operators.${op}`)}</SelectItem>)}</SelectContent>
    </Select>
    {c.field === 'header' && <div className="space-y-1 lg:flex-1 lg:min-w-36">
      <Input aria-label={t('automations.header')} placeholder={t('automations.header')} value={c.header ?? ''} onChange={e => change({ ...c, header: e.target.value })} />
      {issues?.some(i => i.path[0] === 'header') && <p className={errorClass}>{t('automations.badHeader')}</p>}
    </div>}
    {kind !== 'boolean' && c.operator !== 'isEmpty' && c.operator !== 'isNotEmpty' && <div className="space-y-1 lg:flex-1 lg:min-w-44">
      <Value key={c.field} condition={c} change={change} />
      {error && <p className={errorClass}>{t(error.message === 'Invalid regular expression' ? 'automations.badRegex' : 'automations.invalid')}</p>}
    </div>}
  </div>
}

export function Conditions({ node, change, depth = 1, remove }: {
  node: Group; change: (node: Group) => void; depth?: number; remove?: () => void
}) {
  const { t } = useTranslation()
  const children = node.children
  const set = (children: Group['children']) => change({ ...node, children })
  const removeButton = (onClick: () => void) => <Button type="button" variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label={t('common.remove')} onClick={onClick}><X /></Button>
  const mode = <Select value={node.combinator} onValueChange={v => change({ ...node, combinator: v as Group['combinator'] })}>
    <SelectTrigger className="inline-flex w-auto mx-1 h-8" aria-label={t('automations.mode')}><SelectValue /></SelectTrigger>
    <SelectContent>{(['and', 'or'] as const).map(v => <SelectItem key={v} value={v}>{t(`automations.${v}`)}</SelectItem>)}</SelectContent>
  </Select>
  return <div className={depth === 1 ? 'space-y-3' : 'space-y-3 border-l-2 pl-3 sm:pl-5'}>
    <div className="flex items-center justify-between gap-1 text-sm">
      <div><Trans i18nKey="automations.match" components={{ mode }} /></div>
      {remove && removeButton(remove)}
    </div>
    {children.map((child, i) => {
      const replace = (next: Group | Condition) => set(children.map((v, index) => index === i ? next : v))
      const erase = () => set(children.filter((_, index) => index !== i))
      return child.type === 'group'
        ? <Conditions key={i} node={child} depth={depth + 1} change={replace} remove={erase} />
        : <div key={i} className="flex items-start gap-1 rounded-xl bg-muted/40 p-2 lg:bg-transparent lg:p-0">
          <ConditionRow condition={child} change={replace} />{removeButton(erase)}
        </div>
    })}
    {!children.length && <p className={errorClass}>{t('automations.emptyGroup')}</p>}
    <div className="flex flex-wrap gap-1">
      <Button type="button" size="sm" variant="ghost" disabled={children.length >= 20} onClick={() => set([...children, ...group().children])}><Plus />{t('automations.addCondition')}</Button>
      {depth < 3 && <Button type="button" size="sm" variant="ghost" disabled={children.length >= 20} onClick={() => set([...children, group()])}><Plus />{t('automations.addGroup')}</Button>}
    </div>
  </div>
}
