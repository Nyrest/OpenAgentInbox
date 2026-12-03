import { createFileRoute } from '@tanstack/react-router'
import { authorizationMetadata } from '../../../lib/oauth-metadata.server'

export const Route = createFileRoute('/.well-known/oauth-authorization-server/')({
  server: { handlers: { GET: authorizationMetadata } },
})
