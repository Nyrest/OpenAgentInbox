import { expect, test } from 'bun:test'
import { automationSchema } from '@openagentinbox/core/automation-input'
import { createI18n } from '@openagentinbox/i18n'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterContextProvider } from '@tanstack/react-router'
import { renderToStaticMarkup } from 'react-dom/server'
import { I18nextProvider } from 'react-i18next'
import { ToastProvider } from '@/components/ui/toast'
import { TooltipProvider } from '@/components/ui/tooltip'
import { PreferencesProvider } from '@/lib/preferences'
import { automationAccess } from '@/lib/queries/automations'
import { WorkspaceContext, type WorkspaceContextValue } from '@/lib/workspace'
import { Actions, unavailable } from './actions'
import { Conditions } from './conditions'
import { AutomationEditor } from './editor'
import { Automations } from './list'
import { action, changeField, conditionLabel, draft, group, operatorOptions, summary } from './model'

const i18n = createI18n('en')
const t = i18n.t
const render = (element: React.ReactNode) => renderToStaticMarkup(<I18nextProvider i18n={i18n}>{element}</I18nextProvider>)

test('viewer can inspect and test rules without mounting edit controls', () => {
  const root = createRootRoute()
  const router = createRouter({
    routeTree: root.addChildren(['/automations', '/automations/$id'].map(path => createRoute({ getParentRoute: () => root, path }))),
    history: createMemoryHistory(),
  })
  const workspace = { organizationId: 'org', activeOrganization: { role: 'viewer' }, user: { id: 'viewer' } } as WorkspaceContextValue
  const client = new QueryClient()
  const row = { ...draft(t, 'one', 'invoices'), id: 'rule', matchedCount: 0, lastMatchedAt: null }
  client.setQueryData(['inboxes', 'org'], [{ id: 'one', email: 'one@example.test' }])
  client.setQueryData(['automations', 'org', 'item', 'rule'], row)
  client.setQueryData(['automations', 'org', 'list', undefined], [row])
  const view = (ui: React.ReactNode) => render(<RouterContextProvider router={router}>
    <QueryClientProvider client={client}>
      <WorkspaceContext.Provider value={workspace}>
        <PreferencesProvider initialLocale="en" initialTheme="light" initialTimezone="UTC">
          <ToastProvider><TooltipProvider>{ui}</TooltipProvider></ToastProvider>
        </PreferencesProvider>
      </WorkspaceContext.Provider>
    </QueryClientProvider>
  </RouterContextProvider>)
  client.setQueryData(['automations', 'org', 'runs', 'rule'], {
    pages: [{ items: [{ id: 'run', createdAt: new Date(), status: 'failed', actionResults: [{ type: 'decision', error: 'decision_unavailable' }] }], nextCursor: null }],
    pageParams: [undefined],
  })
  const html = view(<AutomationEditor id="rule" />)
  expect(html).toContain(t('automations.runs.decisionUnavailable'))
  expect(html).toContain('one@example.test')
  expect(html).toContain('Subject contains invoice')
  expect(html).toContain('Add label Invoices')
  expect(html).toContain(t('automations.try'))
  expect(html).toContain(t('common.close'))
  expect(html).not.toMatch(/<form|<input|<textarea|role="combobox"| disabled=|>Save<|Add group|Reorder /)
  const list = view(<Automations />)
  expect(list).toContain('Invoices')
  expect(list).not.toMatch(/role="switch"|More options|Reorder |New automation/)
  const rootGroup = group()
  rootGroup.children = [{ type: 'condition', field: 'email', operator: 'ai', value: 'Is this a newsletter?' }]
  client.setQueryData(['automations', 'org', 'list', undefined], [{ ...row, trigger: { match: 'conditions', root: rootGroup } }])
  expect(view(<Automations />)).toContain('<span class="truncate">AI: “Is this a newsletter?”</span>')
  client.clear()
})

test('member needs management grants for every inbox, and viewer grants never enable editing', () => {
  const access = automationAccess('member', ['one'])
  expect(access.canEdit({ inboxIds: ['one'] })).toBe(true)
  expect(access.canEdit({ inboxIds: ['one', 'two'] })).toBe(false)
  expect(access.canEdit({ inboxIds: null })).toBe(false)
  expect(automationAccess('viewer', ['one']).canEdit({ inboxIds: ['one'] })).toBe(false)
  expect(automationAccess('admin').canEdit({ inboxIds: null })).toBe(true)
})

test('condition builder limits nesting, marks empty groups and shows invalid regex by its value', () => {
  const root = group()
  const nested = group()
  const empty = { ...group(), children: [] }
  nested.children.push(empty)
  root.children.push(nested)
  const html = () => render(<Conditions node={root} change={() => {}} />)
  expect(html().match(/Add group/g)).toHaveLength(2)
  expect(html().match(/Add condition/g)).toHaveLength(3)
  expect(html()).toContain(t('automations.emptyGroup'))
  nested.children.pop()
  expect(html()).not.toContain(t('automations.emptyGroup'))
  root.children.push({ type: 'condition', field: 'from', operator: 'matchesRegex', value: '[' })
  expect(html()).toContain(t('automations.badRegex'))
})

test('changing field resets incompatible operators, header names, and values', () => {
  const size = changeField({ type: 'condition', field: 'header', header: 'List-Id', operator: 'contains', value: 'weekly' }, 'size')
  expect(size).toEqual({ type: 'condition', field: 'size', operator: 'eq' })
  const flag = changeField({ ...size, value: 500 }, 'hasAttachments')
  expect(flag).toEqual({ type: 'condition', field: 'hasAttachments', operator: 'isTrue' })
  const html = render(<Conditions node={{ ...group(), children: [flag] }} change={() => {}} />)
  expect(html).not.toContain('aria-label="Value"')
})

test('Drop disables adding actions and cannot coexist with other actions', () => {
  const drop = action('drop')
  const html = render(<Actions items={[drop]} change={() => {}} labels={[]} />)
  expect(html).toContain(t('automations.warning'))
  expect(html).toMatch(/<button[^>]*disabled[^>]*>[^<]*<svg[^>]*[\s\S]*Add action/)
  const rule = draft(t, undefined, 'newsletters')
  expect(unavailable(rule.actions, 'archive')).toBe(true)
  expect(unavailable([action('forward')], 'forward')).toBe(false)
  expect(automationSchema.safeParse({ ...rule, actions: [drop, ...rule.actions] }).success).toBe(false)
})

test('summaries use localized lists and preserve trigger scope, units, and legacy state', () => {
  const invoices = draft(t, 'inbox', 'invoices')
  expect(invoices.inboxIds).toEqual(['inbox'])
  expect(summary(invoices, t, 'en')).toBe('Subject contains invoice or Attachment name ends with .pdf → Add label Invoices')
  expect(summary(draft(t, undefined, 'newsletters'), t, 'en')).toBe('Header List-Id is not empty → Add label Newsletters and Archive')
  expect(summary(draft(t, undefined, 'away'), t, 'en')).toBe('All incoming mail → Auto-reply')
  const root = group()
  root.children = [{ type: 'condition', field: 'size', operator: 'gt', value: 1048576 }]
  expect(summary({ ...invoices, trigger: { match: 'conditions', root }, actions: [{ id: 'a', type: 'archive', value: false }] }, t, 'en')).toBe('Size greater than 1 MB → Unarchive')
})

test('AI decides is last on eligible fields and disabled without a decision model', () => {
  for (const field of ['from', 'to', 'cc', 'replyTo', 'deliveredTo', 'subject', 'body', 'header', 'attachmentName'] as const) {
    expect(operatorOptions(field, true).at(-1)).toEqual({ operator: 'ai', disabled: false })
    expect(operatorOptions(field, false).at(-1)).toEqual({ operator: 'ai', disabled: true })
  }
  for (const field of ['size', 'attachmentCount', 'hasAttachments', 'anyRecipient', 'plusTag', 'attachmentType'] as const) {
    expect(operatorOptions(field, true).some(item => item.operator === 'ai')).toBe(false)
  }
  expect(operatorOptions('email', false)).toEqual([{ operator: 'ai', disabled: true }])
  expect(operatorOptions('email', true)).toEqual([{ operator: 'ai', disabled: false }])
})

test('Entire email uses an AI prompt and scoped chips preserve the field and truncate long prompts', () => {
  const email = changeField({ type: 'condition', field: 'from', operator: 'contains', value: 'Alice' }, 'email')
  expect(email).toEqual({ type: 'condition', field: 'email', operator: 'ai' })
  email.value = 'Is this a newsletter?'
  expect(conditionLabel(email, t, 'en')).toBe('AI: “Is this a newsletter?”')
  const subject = changeField(email, 'subject')
  expect(conditionLabel(subject, t, 'en')).toBe('Subject · AI: “Is this a newsletter?”')
  expect(conditionLabel({ ...subject, value: 'a'.repeat(41) }, t, 'en')).toBe('Subject · AI: “' + 'a'.repeat(40) + '…”')
  expect(changeField(email, 'attachmentType').operator).not.toBe('ai')
  const html = render(<Conditions decisionAvailable node={{ ...group(), children: [email] }} change={() => {}} />)
  expect(html).toContain('rows="3"')
  expect(html).toContain(t('automations.ai.example'))
})
