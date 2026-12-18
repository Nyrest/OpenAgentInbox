import { automationFields, automationOperators, isAIEligible, type AutomationAction, type AutomationDraft, type Condition, type Group } from '@openagentinbox/core/automation-input'
import type { createI18n } from '@openagentinbox/i18n'

type Translator = ReturnType<typeof createI18n>['t']
export type ActionType = AutomationAction['type']
export const templates = ['newsletters', 'invoices', 'away'] as const
export type Template = typeof templates[number]

export function action(type: ActionType, id: string = crypto.randomUUID()): AutomationAction {
  switch (type) {
    case 'addLabels':
    case 'removeLabels': return { id, type, labelNames: [] }
    case 'forward': return { id, type, to: [] }
    case 'autoReply': return { id, type, subject: '', text: '' }
    default: return { id, type }
  }
}

export function group(): Group {
  return { type: 'group', combinator: 'and', children: [{ type: 'condition', field: 'from', operator: 'contains' }] }
}

export function draft(t: Translator, inboxId?: string, template?: Template): AutomationDraft {
  const name = template ? t(`automations.${template}`) : ''
  const draft: AutomationDraft = { name, inboxIds: inboxId ? [inboxId] : null, enabled: true, stopProcessing: false, trigger: { match: 'all' }, actions: [] }
  if (!template) return draft
  const id = crypto.randomUUID()
  if (template === 'away') return { ...draft, actions: [{ id, type: 'autoReply', subject: name, text: '' }] }
  draft.actions.push({ id, type: 'addLabels', labelNames: [name] })
  const root = group()
  if (template === 'newsletters') {
    root.children = [{ type: 'condition', field: 'header', header: 'List-Id', operator: 'isNotEmpty' }]
    draft.actions.push(action('archive'))
  } else {
    root.combinator = 'or'
    root.children = [
      { type: 'condition', field: 'subject', operator: 'contains', value: 'invoice' },
      { type: 'condition', field: 'attachmentName', operator: 'endsWith', value: '.pdf' },
    ]
  }
  return { ...draft, trigger: { match: 'conditions', root } }
}

export function operatorOptions(field: Condition['field'], available: boolean) {
  const operators: readonly Condition['operator'][] = automationOperators[automationFields[field]]
  return operators.filter(op => op !== 'ai' || isAIEligible(field)).map(operator => ({ operator, disabled: operator === 'ai' && !available }))
}

export function changeField(c: Condition, field: Condition['field'], operator = c.operator): Condition {
  const kind = automationFields[field]
  const options: readonly Condition['operator'][] = automationOperators[kind]
  const compatible = options.includes(operator) && (operator !== 'ai' || isAIEligible(field))
  if (!compatible) operator = options[0]!
  const next: Condition = { type: 'condition', field, operator }
  if (field === 'header') next.header = c.header ?? ''
  if (kind === 'boolean' || operator === 'isEmpty' || operator === 'isNotEmpty') return next
  if (compatible && (operator === 'ai') === (c.operator === 'ai') && typeof c.value === (kind === 'number' ? 'number' : 'string') &&
    (kind !== 'number' || field === c.field)) next.value = c.value
  return next
}

export function conditionLabel(c: Condition, t: Translator, locale: string): string {
  const field = c.field === 'header' ? t('automations.summary.header', { name: c.header ?? '' }) : t(`automations.fields.${c.field}`)
  if (c.operator === 'ai') {
    const chars = Array.from(String(c.value ?? '').trim())
    const prompt = chars.length > 40 ? chars.slice(0, 40).join('') + '…' : chars.join('')
    return c.field === 'email' ? t('automations.ai.summary', { prompt }) : t('automations.ai.fieldSummary', { field, prompt })
  }
  const operator = t(`automations.operators.${c.operator}`)
  if (c.value === undefined) return t('automations.summary.simple', { field, operator })
  let value = String(c.value)
  if (typeof c.value === 'number') {
    const mb = c.value >= 1048576
    value = c.field === 'size' ? t('automations.size', {
      value: (c.value / (mb ? 1048576 : 1024)).toLocaleString(locale, { maximumFractionDigits: 6 }),
      unit: t(mb ? 'automations.mb' : 'automations.kb'),
    }) : c.value.toLocaleString(locale)
  }
  return t('automations.summary.condition', { field, operator, value })
}

export function triggerLabel(trigger: AutomationDraft['trigger'], t: Translator, locale: string): string {
  const list = new Intl.ListFormat(locale)
  function describe(node: Group | Condition, nested = false): string {
    if (node.type === 'condition') return conditionLabel(node, t, locale)
    const join = node.combinator === 'and' ? list : new Intl.ListFormat(locale, { type: 'disjunction' })
    const conditions = join.format(node.children.map(child => describe(child, true)))
    return nested && node.children.length > 1 ? t('automations.summary.group', { conditions }) : conditions
  }
  return trigger.match === 'all' ? t('automations.incoming') : describe(trigger.root)
}

export function actionLabel(a: AutomationAction, t: Translator, list: Intl.ListFormat): string {
  if ('labelNames' in a) return t(`automations.summary.${a.type}`, { names: list.format(a.labelNames), count: a.labelNames.length })
  if (a.type === 'forward') return t('automations.summary.forward', { addresses: list.format(a.to) })
  if ('value' in a && a.value === false) return t(a.type === 'archive' ? 'automations.unarchive' : 'automations.unread')
  return t(`automations.actions.${a.type}`)
}

export function summary({ trigger, actions }: AutomationDraft, t: Translator, locale: string): string {
  const list = new Intl.ListFormat(locale)
  const then = list.format(actions.map(a => actionLabel(a, t, list)))
  return t('automations.summary.rule', { when: triggerLabel(trigger, t, locale), then })
}

export function relative(date: Date, locale: string) {
  const seconds = (new Date(date).getTime() - Date.now()) / 1000
  const format = new Intl.RelativeTimeFormat(locale, { style: 'short', numeric: 'auto' })
  for (const [unit, size] of [['day', 86400], ['hour', 3600], ['minute', 60]] as const) {
    if (Math.abs(seconds) >= size) return format.format(Math.round(seconds / size), unit)
  }
  return format.format(Math.round(seconds), 'second')
}
