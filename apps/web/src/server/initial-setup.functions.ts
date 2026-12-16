import { MachineRateLimiter, TransportError } from '@openagentinbox/api-mcp/auth'
import { createInitialAdmin, hasPlatformAdmin, InitialAdminError, verifyInitialSetupToken } from '@openagentinbox/db'
import { createServerFn } from '@tanstack/react-start'
import { getRequest, setResponseHeader, setResponseStatus } from '@tanstack/react-start/server'
import { z } from 'zod'
import { CLIENT_IP_HEADER } from '../lib/auth-constants'
import { getWebRuntime } from '../lib/runtime.server'

const initialAdminInput = z.strictObject({
  token: z.string().min(1).max(100),
  name: z.string().trim().min(1).max(120),
  email: z.email(),
  password: z.string().min(12).max(128),
})

type CreateAdministratorResult =
  | { ok: true }
  | { ok: false; code: InitialAdminError['code'] | 'invalid_token' }

let initialized = false

export const getInitialSetupStatus = createServerFn().handler(async () => {
  setResponseHeader('Cache-Control', 'private, no-store')
  if (!initialized) {
    const { db } = await getWebRuntime()
    if (await hasPlatformAdmin(db)) initialized = true
  }
  return { needsAdmin: !initialized }
})

export const createInitialAdministrator = createServerFn({ method: 'POST' })
  .validator((input: z.input<typeof initialAdminInput>) => initialAdminInput.safeParse(input).data ?? null)
  .handler(async ({ data }): Promise<CreateAdministratorResult> => {
    setResponseHeader('Cache-Control', 'private, no-store')
    const { db, auth } = await getWebRuntime()
    if (await hasPlatformAdmin(db)) return { ok: false, code: 'already_initialized' }

    const { headers } = getRequest()
    const limiter = new MachineRateLimiter(db, { limit: 10, windowMs: 15 * 60_000 })
    try {
      await limiter.consume(`initial-setup:${headers.get(CLIENT_IP_HEADER) ?? 'unknown'}`)
    } catch (error) {
      if (!(error instanceof TransportError) || error.code !== 'rate_limited') throw error
      setResponseStatus(429)
      const retryAfter = new Headers(error.headers).get('Retry-After')
      if (retryAfter) setResponseHeader('Retry-After', retryAfter)
      return { ok: false, code: 'invalid_input' }
    }

    if (!data) return { ok: false, code: 'invalid_input' }
    if (!(await verifyInitialSetupToken(db, data.token))) {
      return { ok: false, code: await hasPlatformAdmin(db) ? 'already_initialized' : 'invalid_token' }
    }

    const { name, password } = data
    const email = data.email.toLowerCase()
    try {
      await createInitialAdmin(db, auth, { name, email, password })
    } catch (error) {
      if (error instanceof InitialAdminError) return { ok: false, code: error.code }
      throw error
    }

    const response = await auth.api.signInEmail({ body: { email, password }, headers, asResponse: true })
    const cookies = response.headers.getSetCookie()
    if (!response.ok || !cookies.length) throw new Error('Initial administrator sign-in failed')
    setResponseHeader('Set-Cookie', cookies)
    return { ok: true }
  })
