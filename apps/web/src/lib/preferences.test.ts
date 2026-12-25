import { expect, test } from 'bun:test'
import { createI18n } from '@openagentinbox/i18n'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { I18nextProvider } from 'react-i18next'
import { readRemoteImagesCookie } from '../server/auth.functions'
import { effectiveTimezone, PreferencesProvider, usePreferences } from './preferences'

test('server rendering uses UTC only when the profile has no zone', () => {
  function Clock() {
    return usePreferences().timezone
  }
  const i18n = createI18n('en')
  const render = (initialTimezone: string | null) => renderToStaticMarkup(
    createElement(I18nextProvider, { i18n }, createElement(PreferencesProvider, {
      initialLocale: 'en', initialTheme: 'system', userId: 'alice', initialTimezone, children: createElement(Clock),
    })),
  )
  expect(render(null)).toBe('UTC')
  expect(render('Asia/Singapore')).toBe('Asia/Singapore')
})

test('unset profiles follow the browser after hydration and explicit UTC wins', () => {
  expect(effectiveTimezone('alice', null, 'UTC', null)).toBe('UTC')
  expect(effectiveTimezone('alice', null, 'Asia/Kolkata', null)).toBe('Asia/Kolkata')
  expect(effectiveTimezone('alice', 'UTC', 'Asia/Kolkata', null)).toBe('UTC')
})

test('a timezone selected in Settings applies only to the current account', () => {
  const choice = { userId: 'alice', timezone: 'Asia/Singapore' }
  expect(effectiveTimezone('alice', null, 'Asia/Kolkata', choice)).toBe('Asia/Singapore')
  expect(effectiveTimezone(undefined, null, 'Asia/Kolkata', choice)).toBe('Asia/Kolkata')
  expect(effectiveTimezone('bob', null, 'Asia/Kolkata', choice)).toBe('Asia/Kolkata')
  expect(effectiveTimezone('bob', 'UTC', 'Asia/Kolkata', choice)).toBe('UTC')
})

test('only the consenting session user can load remote images', () => {
  const cookie = 'other=1; oai_remote_images=alice; theme=light'
  expect(readRemoteImagesCookie(cookie, 'alice')).toBe(true)
  expect(readRemoteImagesCookie(cookie, 'bob')).toBe(false)
  expect(readRemoteImagesCookie(cookie)).toBe(false)
  expect(readRemoteImagesCookie(null, 'alice')).toBe(false)
  expect(readRemoteImagesCookie('oai_remote_images=1', 'alice')).toBe(false)
})

test('account changes reset consent before rendering and opt-out expires the cookie', async () => {
  const source = await Bun.file(new URL('./preferences.tsx', import.meta.url)).text()
  const root = await Bun.file(new URL('../routes/__root.tsx', import.meta.url)).text()
  expect(root).toContain('userId={preferences?.userId}')
  expect(source).toContain('if (remote.userId !== userId) setRemote({ userId, enabled: initialLoadRemoteImages })')
  expect(source).toContain("writeClientCookie('oai_remote_images', next ? encodeURIComponent(userId) : '')")
  expect(source).toContain('Max-Age=${value ? 31536000 : 0}')
  expect(source).toContain("localStorage.removeItem('oai_remote_images')")
  expect(source).not.toMatch(/localStorage\.(get|set)Item\('oai_remote_images'/)
})
