import { getWebRuntime } from './runtime.server'

export async function handleAuthRequest({ request }: { request: Request }): Promise<Response> {
  try {
    const { auth } = await getWebRuntime()
    const response = await auth.handler(request)
    const path = new URL(request.url).pathname
    if (response.status >= 400 && path.includes('/oauth2/')) {
      // OAuth error codes are standard strings; the body never holds secrets on an error response.
      const error = await response.clone().json().then((body: { error?: unknown }) => body.error, () => undefined)
      console.warn(JSON.stringify({
        event: 'oauth_request_rejected', path, status: response.status, error: typeof error === 'string' ? error : undefined,
        userAgent: request.headers.get('user-agent')?.slice(0, 200),
      }))
    }
    return response
  } catch {
    console.error(JSON.stringify({ event: 'auth_request_failed' }))
    return Response.json({ error: { code: 'internal_error', message: 'Authentication unavailable' } }, {
      status: 503,
      headers: { 'Cache-Control': 'no-store' },
    })
  }
}
