import { createFileRoute } from '@tanstack/react-router'
import { handlePublicApi } from '../../../lib/public-transports.server'

export const Route = createFileRoute('/api/v1/$')({
  server: {
    handlers: { GET: handlePublicApi, POST: handlePublicApi, PATCH: handlePublicApi, PUT: handlePublicApi, DELETE: handlePublicApi },
  },
})
