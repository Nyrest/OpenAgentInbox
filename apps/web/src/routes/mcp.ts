import { createFileRoute } from '@tanstack/react-router'
import { handleMcp } from '../lib/public-transports.server'

export const Route = createFileRoute('/mcp')({
  server: { handlers: { GET: handleMcp, POST: handleMcp, DELETE: handleMcp } },
})
