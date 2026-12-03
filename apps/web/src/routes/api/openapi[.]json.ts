import { getOpenApiDocument } from '@openagentinbox/api-mcp'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/api/openapi.json')({
  server: { handlers: { GET: () => Response.json(getOpenApiDocument()) } },
})
