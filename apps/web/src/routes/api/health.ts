import { createFileRoute } from '@tanstack/react-router'
import { createHealthHandler } from '../../lib/health.server'
import { getWebRuntime } from '../../lib/runtime.server'

export const Route = createFileRoute('/api/health')({
  server: { handlers: { GET: createHealthHandler(getWebRuntime) } },
})
