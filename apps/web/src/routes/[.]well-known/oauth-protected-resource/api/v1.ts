import { createFileRoute } from '@tanstack/react-router'
import { protectedResourceMetadata } from '../../../../lib/oauth-metadata.server'

export const Route = createFileRoute('/.well-known/oauth-protected-resource/api/v1')({
  server: { handlers: { GET: () => protectedResourceMetadata('/api/v1') } },
})
