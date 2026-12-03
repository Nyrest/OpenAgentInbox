import { createFileRoute } from '@tanstack/react-router'
import { uploadAttachment } from '../../../lib/mail-routes.server'

export const Route = createFileRoute('/api/attachments/upload')({
  server: { handlers: { POST: uploadAttachment } },
})
