import { getRequest, setResponseHeader } from '@tanstack/react-start/server'
import { getWebRuntime } from '../lib/runtime.server'

export async function requireWebSession() {
  setResponseHeader('Cache-Control', 'private, no-store')
  const request = getRequest()
  const services = await getWebRuntime()
  const actor = await services.authz.requireSession(request.headers)
  return { ...services, actor, request }
}
