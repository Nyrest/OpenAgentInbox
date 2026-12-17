import {
  attachmentLocatorSchema, draftAttachmentSchema, forwardMessageSchema, inboxLabelInputSchema, inboxMessageListSchema, mailIdSchema,
  messageLabelSchema, messageListSchema, messageLocatorSchema, messageStateSchema, replyMessageSchema,
  sendMessageSchema, threadListSchema, threadLocatorSchema,
} from '@openagentinbox/core'
import { ValidationError } from '@openagentinbox/shared'
import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { requireWebSession } from './session.server'

const inbox = z.strictObject({ inboxId: mailIdSchema })

export const listMessages = createServerFn()
  .validator(messageListSchema.extend({ organizationId: mailIdSchema.optional() }))
  .handler(async ({ data: { organizationId, ...filters } }) => {
    const { actor, messages } = await requireWebSession()
    return messages.listMessages(actor, filters, organizationId)
  })

export const listInboxMessages = createServerFn().validator(inboxMessageListSchema).handler(async ({ data }) => {
  const { actor, messages } = await requireWebSession()
  return messages.listInboxMessages(actor, data)
})

export const listThreads = createServerFn().validator(threadListSchema).handler(async ({ data }) => {
  const { actor, messages } = await requireWebSession()
  return messages.listThreads(actor, data)
})

export const getMessage = createServerFn()
  .validator(messageLocatorSchema.extend({ allowRemoteImages: z.boolean().optional() }))
  .handler(async ({ data }) => {
    const { actor, messages } = await requireWebSession()
    return messages.getMessage(actor, data)
  })

export const getMessageRawSource = createServerFn()
  .validator(messageLocatorSchema)
  .handler(async ({ data }) => {
    const { actor, messages } = await requireWebSession()
    return messages.getRawMessage(actor, data)
  })

export const getThread = createServerFn().validator(threadLocatorSchema).handler(async ({ data }) => {
  const { actor, messages } = await requireWebSession()
  return messages.getThread(actor, data)
})

export const sendMessage = createServerFn({ method: 'POST' }).validator(sendMessageSchema).handler(async ({ data }) => {
  const { actor, messages } = await requireWebSession()
  return messages.send(actor, data)
})

export const replyToMessage = createServerFn({ method: 'POST' }).validator(replyMessageSchema).handler(async ({ data }) => {
  const { actor, messages } = await requireWebSession()
  return messages.reply(actor, data)
})

export const forwardMessage = createServerFn({ method: 'POST' }).validator(forwardMessageSchema).handler(async ({ data }) => {
  const { actor, messages } = await requireWebSession()
  return messages.forward(actor, data)
})

export const updateMessageState = createServerFn({ method: 'POST' }).validator(messageStateSchema).handler(async ({ data }) => {
  const { actor, messages } = await requireWebSession()
  return messages.setMessageState(actor, data)
})

export const setMessageTrashed = createServerFn({ method: 'POST' })
  .validator(messageLocatorSchema.extend({ trashed: z.boolean() }))
  .handler(async ({ data }) => {
    const { actor, messages } = await requireWebSession()
    return messages.setMessageState(actor, data)
  })

export const setMessageSpam = createServerFn({ method: 'POST' })
  .validator(messageLocatorSchema.extend({ spam: z.boolean() }))
  .handler(async ({ data }) => {
    const { actor, messages } = await requireWebSession()
    return messages.setMessageState(actor, data)
  })

export const setMessageLabel = createServerFn({ method: 'POST' }).validator(messageLabelSchema).handler(async ({ data }) => {
  const { actor, messages } = await requireWebSession()
  await messages.setMessageLabel(actor, data)
  return { assigned: data.assigned }
})

export const listInboxLabels = createServerFn().validator(inbox).handler(async ({ data }) => {
  const { actor, labels } = await requireWebSession()
  return labels.list(actor, data.inboxId)
})

export const createInboxLabel = createServerFn({ method: 'POST' }).validator(inboxLabelInputSchema).handler(async ({ data }) => {
  const { actor, labels } = await requireWebSession()
  return labels.create(actor, data)
})

export const deleteInboxLabel = createServerFn({ method: 'POST' })
  .validator(inbox.extend({ labelId: mailIdSchema }))
  .handler(async ({ data }) => {
    const { actor, labels } = await requireWebSession()
    await labels.remove(actor, data.inboxId, data.labelId)
    return { deleted: true }
  })

export const uploadDraftAttachment = createServerFn({ method: 'POST' })
  .validator(z.instanceof(FormData))
  .handler(async ({ data }) => {
    const { actor, attachments } = await requireWebSession()
    const file = data.get('file')
    if (!(file instanceof File)) throw new ValidationError('Attachment file is required')
    const contentType = file.type.split(';', 1)[0]?.trim() || 'application/octet-stream'
    const input = draftAttachmentSchema.safeParse({
      inboxId: data.get('inboxId'), draftId: data.get('draftId'), filename: file.name,
      contentType, contentId: data.get('contentId') ?? undefined,
    })
    if (!input.success) throw new ValidationError('Invalid attachment upload')
    return attachments.uploadDraft(actor, input.data, file.stream())
  })

export const deleteDraftAttachment = createServerFn({ method: 'POST' })
  .validator(attachmentLocatorSchema)
  .handler(async ({ data }) => {
    const { actor, attachments } = await requireWebSession()
    return attachments.removeDraft(actor, data)
  })
