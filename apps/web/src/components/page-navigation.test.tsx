import { expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { I18nextProvider } from 'react-i18next'
import { createI18n } from '@openagentinbox/i18n'
import { previousMessageRows } from '@/lib/queries/inbox'
import { Route as admin } from '@/routes/_app/admin'
import { Route as developer } from '@/routes/_app/developer'
import { Route as domains } from '@/routes/_app/domains'
import { latestDraft, markOpenedMessage, Route as inbox, visibleMessage } from '@/routes/_app/inbox'
import { Route as inboxes } from '@/routes/_app/inboxes'
import { Route as settings } from '@/routes/_app/settings'
import { Route as workspace } from '@/routes/_app/workspace'
import { ChangePasswordCard } from './change-password-card'
import { Tabs, TabsContent } from './ui/tabs'
import { ToastProvider } from './ui/toast'

test('draft and scheduled lists suppress read effects even with cached detail', () => {
  const locator = { inboxId: 'box', messageId: 'a' }
  const inbound = { inboxId: 'box', id: 'a', direction: 'inbound' as const, readAt: null }
  const opened = { current: null }
  const calls: unknown[] = []
  for (const hidden of [true, false, true, false]) {
    markOpenedMessage(opened, visibleMessage(locator, hidden), inbound, false, target => calls.push(target))
    if (hidden) expect(opened.current).toBeNull()
  }
  expect(calls).toEqual([locator, locator])
})

test('a late draft cannot replace a newer draft or reopen a superseded composition', async () => {
  const generation = { current: 0 }
  const first = Promise.withResolvers<string>()
  const opened: string[] = []
  const open = (draft: string) => opened.push(draft)
  const pending = latestDraft(generation, first.promise, open)
  await latestDraft(generation, Promise.resolve('B'), open)
  expect(opened).toEqual(['B'])
  first.resolve('A')
  await pending

  const stale = latestDraft(generation, Promise.resolve('A'), open)
  generation.current++
  await stale
  const failed = latestDraft(generation, Promise.reject(new Error('stale')), open)
  generation.current++
  await failed
  expect(opened).toEqual(['B'])
})

test('dashboard and row selections mark inbound mail once, preserving explicit unread until reopened', () => {
  const locator = { inboxId: 'box', messageId: 'a' }
  const inbound = { inboxId: 'box', id: 'a', direction: 'inbound' as const, readAt: null }
  const opened = { current: null }
  const calls: unknown[] = []
  const mark = (target: typeof locator) => { calls.push(target) }
  markOpenedMessage(opened, locator, undefined, false, mark)
  markOpenedMessage(opened, locator, { ...inbound, id: 'old' }, false, mark)
  expect(calls).toHaveLength(0)
  markOpenedMessage(opened, locator, inbound, false, mark)
  markOpenedMessage(opened, { ...locator }, inbound, false, mark)
  expect(calls).toEqual([locator])
  for (const viewer of [true, false]) {
    markOpenedMessage(opened, null, undefined, viewer, mark)
    markOpenedMessage(opened, locator, inbound, viewer, mark)
    expect(calls).toHaveLength(viewer ? 1 : 2)
  }
  for (const detail of [{ ...inbound, readAt: new Date() }, { ...inbound, direction: 'outbound' as const }]) {
    markOpenedMessage(opened, null, undefined, false, mark)
    markOpenedMessage(opened, locator, detail, false, mark)
    markOpenedMessage(opened, locator, inbound, false, mark)
    expect(calls).toHaveLength(2)
  }
})

test('mobile reader offers Back before and after successful loading and names the icon-only inboxes link', async () => {
  const source = await Bun.file(new URL('../routes/_app/inbox.tsx', import.meta.url)).text()
  expect(source).toContain('detailQuery.isLoadingError || detailQuery.isLoading || !detail')
  expect(source.match(/\{backToList\}/g)).toHaveLength(2)
  expect(source).toContain("aria-label={t('common.back')}")
  expect(source).toContain(`<Link to="/inboxes" aria-label={t('inboxes.backToInboxes')}`)
})

test('tabs, folders, selections and dialogs leave the route match identity unchanged', () => {
  for (const route of [admin, developer, domains, inbox, inboxes, settings, workspace]) {
    expect(route.options.loaderDeps).toBeUndefined()
  }
})

test('only populated message lists from the same workspace and inbox can serve as placeholders', () => {
  const scope = { organizationId: 'org', inboxId: 'account' }
  const keys = ['messages', 'org', 'account', 'starred', undefined, 'previous search']
  const populated = { pages: [{ items: [] }, { items: [{ id: 'a' }] }] }
  expect(previousMessageRows(populated, keys, scope)).toBe(populated)
  expect(previousMessageRows({ pages: [{ items: [] }] }, keys, scope)).toBeUndefined()
  expect(previousMessageRows(populated, ['drafts', 'org', 'account'], scope)).toBeUndefined()
  expect(previousMessageRows(populated, keys, { organizationId: 'org' })).toBeUndefined()
  expect(previousMessageRows(populated, keys, { ...scope, organizationId: 'other' })).toBeUndefined()
})

test('the shell owns the pathname fade and switching tab content never replays it', async () => {
  const shell = await Bun.file(new URL('../routes/_app.tsx', import.meta.url)).text()
  expect(shell).toContain('<main key={pathname} className="flex-1 min-w-0 animate-page-in">')
  const panel = renderToStaticMarkup(<Tabs defaultValue="a"><TabsContent value="a">A</TabsContent></Tabs>)
  expect(panel).toContain('data-slot="tabs-content"')
  expect(panel).not.toContain('animate-page-in')
})

test('account security hides password inputs for passwordless users and defaults to session revocation', () => {
  const i18n = createI18n('en')
  const card = (hasPassword: boolean) => renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <ToastProvider><ChangePasswordCard hasPassword={hasPassword} /></ToastProvider>
    </I18nextProvider>,
  )
  expect(card(false)).toContain(i18n.t('settings.noPassword'))
  expect(card(false)).not.toContain('type="password"')
  const html = card(true)
  expect(html.match(/type="password"/g)).toHaveLength(3)
  expect(html.match(/autoComplete="new-password"/gi)).toHaveLength(2)
  expect(html).toContain('aria-checked="true"')
})
