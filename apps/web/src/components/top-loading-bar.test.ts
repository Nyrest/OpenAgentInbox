import { expect, test } from 'bun:test'
import { delayLoadingBar, isPathPending } from './top-loading-bar'

test('a fast navigation cancels the loading bar, a slow one waits 120 ms', async () => {
  const start = performance.now()
  let shownAt = 0
  let cancelled = true
  const cancel = delayLoadingBar(() => { cancelled = false })
  cancel()
  const stop = delayLoadingBar(() => { shownAt = performance.now() - start })
  expect(shownAt).toBe(0)
  await Bun.sleep(170)
  stop()
  expect(cancelled).toBe(true)
  expect(shownAt).toBeGreaterThanOrEqual(115)
})

test('only an unresolved navigation to another pathname starts page progress', () => {
  const location = { pathname: '/settings', search: '?tab=security' }
  const pending = { status: 'pending', isLoading: true, location } as const
  expect(isPathPending(pending)).toBe(false)
  expect(isPathPending({ ...pending, resolvedLocation: { pathname: '/settings' } })).toBe(false)
  expect(isPathPending({ ...pending, resolvedLocation: { pathname: '/inbox' } })).toBe(true)
  expect(isPathPending({ status: 'idle', isLoading: false, location, resolvedLocation: { pathname: '/inbox' } })).toBe(false)
})
