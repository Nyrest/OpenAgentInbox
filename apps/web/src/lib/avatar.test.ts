import { expect, test } from 'bun:test'
import { STORAGE_CACHE_MAX_BYTES, STORAGE_CACHE_TTL_MS, type S3AttachmentStorage, type StorageCacheType } from '@openagentinbox/storage'
import { createAvatarResolver } from './avatar.server'

function cacheFixture() {
  const entries = new Map<string, NonNullable<Awaited<ReturnType<S3AttachmentStorage['readCache']>>>>()
  const cache: Pick<S3AttachmentStorage, 'readCache' | 'writeCache'> = {
    async readCache(type, id) {
      return entries.get(`${type}/${id}`) ?? null
    },
    async writeCache(type: StorageCacheType, id, bytes, contentType) {
      entries.set(`${type}/${id}`, { bytes, contentType, expiresAt: Date.now() + STORAGE_CACHE_TTL_MS[type] })
    },
  }
  return { cache, entries }
}

test('avatar resolution sends only a hash, deduplicates concurrent lookups, and reuses S3 hits', async () => {
  const { cache, entries } = cacheFixture()
  const calls: URL[] = []
  const resolve = createAvatarResolver(async (url, options) => {
    calls.push(url)
    expect(options.redirect).toBe('error')
    return new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'image/png' } })
  })
  const [first, shared] = await Promise.all([
    resolve(cache, 'SENDER@example.com', async () => {}),
    resolve(cache, ' sender@example.com ', async () => {}),
  ])
  expect(first.src).toBe('data:image/png;base64,AQID')
  expect(shared).toEqual(first)
  expect((await resolve(cache, 'sender@example.com', async () => {})).src).toBe(first.src)
  expect(calls).toHaveLength(1)
  expect(calls[0]!.origin).toBe('https://gravatar.com')
  expect(calls[0]!.pathname).toMatch(/^\/avatar\/[a-f0-9]{64}$/)
  expect(Object.fromEntries(calls[0]!.searchParams)).toEqual({ size: '96', d: '404' })
  expect(calls[0]!.href).not.toContain('example.com')
  expect([...entries.keys()]).toEqual([`avatars/${calls[0]!.pathname.split('/').at(-1)}`])
})

test('avatar resolution caches confirmed misses and retries temporary or invalid responses', async () => {
  const { cache, entries } = cacheFixture()
  const calls: URL[] = []
  const missing = createAvatarResolver(async (url) => {
    calls.push(url)
    return new Response(null, { status: 404 })
  })
  expect((await missing(cache, 'missing@example.com', async () => {})).src).toBeNull()
  expect((await missing(cache, 'missing@example.com', async () => {})).src).toBeNull()
  expect(calls).toHaveLength(2)
  expect(calls[1]!.origin).toBe('https://seccdn.libravatar.org')
  expect(calls[1]!.pathname).toBe(calls[0]!.pathname)
  expect(Object.fromEntries(calls[1]!.searchParams)).toEqual({ s: '96', d: '404', gravatarproxy: 'n' })
  expect([...entries.keys()][0]).toStartWith('avatar-misses/')

  const unavailable = createAvatarResolver(async (url) => url.hostname === 'gravatar.com'
    ? new Response(null, { status: 503 })
    : new Response(new Uint8Array(STORAGE_CACHE_MAX_BYTES + 1), { headers: { 'Content-Type': 'image/png' } }))
  expect((await unavailable(cache, 'unavailable@example.com', async () => {})).src).toBeNull()
  expect(entries.size).toBe(1)
})
