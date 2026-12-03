import { scopeSchema } from '@openagentinbox/shared'
import { getWebRuntime } from './runtime.server'

const headers = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=300' }

export async function authorizationMetadata() {
  const { auth } = await getWebRuntime()
  return Response.json(await auth.api.getOAuthServerConfig(), { headers })
}

export async function protectedResourceMetadata(resource: '/mcp' | '/api/v1') {
  const { auth } = await getWebRuntime()
  const metadata = await auth.api.getOAuthServerConfig()
  const origin = new URL(String(auth.options.baseURL)).origin
  return Response.json({
    resource: origin + resource,
    authorization_servers: [metadata.issuer],
    bearer_methods_supported: ['header'],
    scopes_supported: scopeSchema.options,
  }, { headers })
}
