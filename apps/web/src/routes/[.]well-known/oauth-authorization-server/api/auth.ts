import { createFileRoute } from '@tanstack/react-router'
import { handleAuthRequest } from '../../../../lib/auth-handler.server'

export const Route = createFileRoute('/.well-known/oauth-authorization-server/api/auth')({
  server: { handlers: { GET: handleAuthRequest, HEAD: handleAuthRequest } },
})
