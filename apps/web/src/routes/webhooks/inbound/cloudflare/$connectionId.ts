import { createFileRoute } from '@tanstack/react-router'
import { createWebhookHandler } from '../../../../lib/mail-routes.server'

export const Route = createFileRoute('/webhooks/inbound/cloudflare/$connectionId')({
  server: { handlers: { POST: createWebhookHandler('cloudflare') } },
})
