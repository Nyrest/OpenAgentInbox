import { createFileRoute } from '@tanstack/react-router'
import { handleAuthRequest } from '../../../lib/auth-handler.server'

export const Route = createFileRoute('/api/auth/$')({
  server: { handlers: { GET: handleAuthRequest, POST: handleAuthRequest } },
})
