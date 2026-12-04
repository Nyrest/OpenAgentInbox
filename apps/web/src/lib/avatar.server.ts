import { createHash } from 'node:crypto'
import { MachineRateLimiter } from '@openagentinbox/api-mcp/auth'
import { STORAGE_CACHE_MAX_BYTES, STORAGE_CACHE_TTL_MS, type S3AttachmentStorage } from '@openagentinbox/storage'

const avatarProviders = [
  { origin: 'https://gravatar.com', query: 'size=96&d=404' },
  { origin: 'https://seccdn.libravatar.org', query: 's=96&d=404&gravatarproxy=n' },
]
const avatarTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif'])
const fallback = () => ({ src: null, expiresAt: Date.now() + 60_000 })
const lookupLimit = new MachineRateLimiter({ limit: 120 })

type Avatar = { src: string | null; expiresAt: number }
type AvatarCache = Pick<S3AttachmentStorage, 'readCache' | 'writeCache'>
type AvatarRequest = (url: URL, options: RequestInit) => Promise<Response>

function imageSrc(bytes: Uint8Array, contentType: string) {
  return `data:${contentType};base64,${Buffer.from(bytes).toString('base64')}`
}

async function readImage(response: Response) {
  const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
  if (!response.ok || !contentType || !avatarTypes.has(contentType) || !response.body
    || Number(response.headers.get('content-length')) > STORAGE_CACHE_MAX_BYTES) {
    await response.body?.cancel()
    return null
  }
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = response.body.getReader()
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      size += next.value.length
      if (size > STORAGE_CACHE_MAX_BYTES) return null
      chunks.push(next.value)
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  return size ? { bytes: Buffer.concat(chunks, size), contentType } : null
}

export function createAvatarResolver(request: AvatarRequest = fetch) {
  const pending = new Map<string, Promise<Avatar>>()

  async function lookup(cache: AvatarCache, hash: string, userId: string): Promise<Avatar> {
    const read = (type: 'avatars' | 'avatar-misses') =>
      cache.readCache(type, hash, AbortSignal.timeout(2_000)).catch(() => null)
    const [avatar, miss] = await Promise.all([read('avatars'), read('avatar-misses')])
    if (avatar?.bytes.length && avatarTypes.has(avatar.contentType)) {
      return { src: imageSrc(avatar.bytes, avatar.contentType), expiresAt: avatar.expiresAt }
    }
    if (miss) return { src: null, expiresAt: miss.expiresAt }

    lookupLimit.consume(userId)
    const write = async (type: 'avatars' | 'avatar-misses', bytes: Uint8Array, contentType: string) => {
      const expiresAt = Date.now() + STORAGE_CACHE_TTL_MS[type]
      await cache.writeCache(type, hash, bytes, contentType, AbortSignal.timeout(2_000)).catch(() => {})
      return expiresAt
    }

    let notFound = true
    // Send only the hash to fixed HTTPS origins and refuse redirects.
    for (const { origin, query } of avatarProviders) {
      try {
        const url = new URL(`/avatar/${hash}?${query}`, origin)
        const response = await request(url, { redirect: 'error', signal: AbortSignal.timeout(2_500) })
        if (response.status === 404) {
          await response.body?.cancel()
          continue
        }
        notFound = false
        const image = await readImage(response)
        if (!image) continue
        const expiresAt = await write('avatars', image.bytes, image.contentType)
        return { src: imageSrc(image.bytes, image.contentType), expiresAt }
      } catch {
        notFound = false
      }
    }
    if (!notFound) return fallback()
    const expiresAt = await write('avatar-misses', new Uint8Array(), 'application/octet-stream')
    return { src: null, expiresAt }
  }

  return (cache: AvatarCache, email: string, userId: string) => {
    const hash = createHash('sha256').update(email.trim().toLowerCase()).digest('hex')
    const existing = pending.get(hash)
    if (existing) return existing
    const result = lookup(cache, hash, userId).catch(fallback).finally(() => pending.delete(hash))
    pending.set(hash, result)
    return result
  }
}

export const resolveAvatar = createAvatarResolver()
