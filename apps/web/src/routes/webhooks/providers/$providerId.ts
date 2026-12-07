import { createFileRoute } from '@tanstack/react-router'
import { createWebhookHandler } from '../../../lib/mail-routes.server'

export const Route = createFileRoute('/webhooks/providers/$providerId')({
  server: { handlers: { POST: createWebhookHandler() } },
})
