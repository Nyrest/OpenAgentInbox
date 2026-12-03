import { getEnhancedAvatar } from '@/server/avatars.functions'

const DAY_MS = 86_400_000
const CACHE_NAME = 'openagentinbox-avatars-v1'

export async function loadAvatar(userId: string, email: string) {
  type Avatar = Awaited<ReturnType<typeof getEnhancedAvatar>>
  let browserCache: Cache | undefined
  let cacheKey: string | undefined
  try {
    if (globalThis.caches && globalThis.crypto?.subtle) {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${userId}\0${email}`))
      const id = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
      cacheKey = new URL(`/_avatar-cache/${id}`, window.location.origin).href
      browserCache = await caches.open(CACHE_NAME)
      const response = await browserCache.match(cacheKey)
      if (response) {
        const saved: Avatar = await response.json()
        if (saved.expiresAt > Date.now()) return saved
        await browserCache.delete(cacheKey)
      }
    }
  } catch {
    // In-memory query caching still works if browser storage is unavailable.
  }

  const result = await getEnhancedAvatar({ data: { email } })
  const maxAge = result.src ? DAY_MS : DAY_MS / 48
  const avatar = { ...result, expiresAt: Math.min(result.expiresAt, Date.now() + maxAge) }
  if (browserCache && cacheKey && avatar.expiresAt > Date.now()) {
    await browserCache.put(cacheKey, Response.json(avatar)).catch(() => {})
  }
  return avatar
}
