import { createRestHandler } from '@openagentinbox/api-mcp'
import { createMcpHandler } from '@openagentinbox/api-mcp/mcp'
import { getWebRuntime, type WebRuntime } from './runtime.server'

function bindTransports(runtime: WebRuntime) {
  const origin = new URL(String(runtime.auth.options.baseURL)).origin
  return {
    rest: createRestHandler(runtime, {
      resourceUrl: `${origin}/api/v1`,
      resourceMetadataUrl: `${origin}/.well-known/oauth-protected-resource/api/v1`,
    }),
    mcp: createMcpHandler(runtime, {
      resourceUrl: `${origin}/mcp`,
      resourceMetadataUrl: `${origin}/.well-known/oauth-protected-resource/mcp`,
      allowedOrigins: [origin],
    }),
  }
}

const transports = new WeakMap<WebRuntime, ReturnType<typeof bindTransports>>()

async function dispatch(request: Request, transport: 'rest' | 'mcp') {
  try {
    const runtime = await getWebRuntime()
    let handler = transports.get(runtime)
    if (!handler) {
      handler = bindTransports(runtime)
      transports.set(runtime, handler)
    }
    const response = await handler[transport](request)
    if (response.status >= 400 && response.status !== 401) {
      // 401 is the normal OAuth discovery challenge; anything else means a client was turned away.
      console.warn(JSON.stringify({
        event: 'public_transport_rejected', transport, method: request.method, status: response.status,
        origin: request.headers.get('origin'), userAgent: request.headers.get('user-agent')?.slice(0, 200),
      }))
    }
    return response
  } catch {
    console.error(JSON.stringify({ event: 'public_transport_failed', transport }))
    return Response.json({ error: { code: 'internal_error', message: 'Service unavailable' } }, { status: 503 })
  }
}

export function handlePublicApi({ request }: { request: Request }) {
  return dispatch(request, 'rest')
}

export function handleMcp({ request }: { request: Request }) {
  return dispatch(request, 'mcp')
}
