import { renderApiReference } from '@openagentinbox/api-mcp'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/api/docs')({
  server: { handlers: { GET: () => renderApiReference() } },
})
