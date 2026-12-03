import { createFileRoute } from '@tanstack/react-router'
import { downloadAttachment } from '../../../lib/mail-routes.server'

export const Route = createFileRoute('/api/attachments/$attachmentId')({
  server: { handlers: { GET: downloadAttachment } },
})
