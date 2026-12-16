import { expect, test } from 'bun:test'
import { delayLoadingBar } from './top-loading-bar'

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
