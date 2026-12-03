import { createFileRoute } from '@tanstack/react-router'
import { protectedResourceMetadata } from '../../../lib/oauth-metadata.server'

export const Route = createFileRoute('/.well-known/oauth-protected-resource/mcp')({
  server: { handlers: { GET: () => protectedResourceMetadata('/mcp') } },
})
