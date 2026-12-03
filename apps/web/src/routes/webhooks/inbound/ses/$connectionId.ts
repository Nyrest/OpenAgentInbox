import { createFileRoute } from '@tanstack/react-router'
import { createWebhookHandler } from '../../../../lib/mail-routes.server'

export const Route = createFileRoute('/webhooks/inbound/ses/$connectionId')({
  server: { handlers: { POST: createWebhookHandler('ses') } },
})
