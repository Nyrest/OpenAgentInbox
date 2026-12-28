import { createFileRoute } from '@tanstack/react-router'
import { authorizationMetadata } from '../../../../lib/oauth-metadata.server'

export const Route = createFileRoute('/.well-known/openid-configuration/api/auth')({
  server: { handlers: { GET: authorizationMetadata } },
})
