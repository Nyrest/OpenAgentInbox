import { getWebRuntime } from './runtime.server'

export async function handleAuthRequest({ request }: { request: Request }): Promise<Response> {
  try {
    const { auth } = await getWebRuntime()
    return await auth.handler(request)
  } catch {
    console.error(JSON.stringify({ event: 'auth_request_failed' }))
    return Response.json({ error: { code: 'internal_error', message: 'Authentication unavailable' } }, {
      status: 503,
      headers: { 'Cache-Control': 'no-store' },
    })
  }
}
