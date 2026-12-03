import {
  createDraftSchema, draftListSchema, draftLocatorSchema, inboxDraftListSchema, rescheduleDraftSchema, scheduleDraftSchema,
  scheduleLocatorSchema, sendDraftSchema, updateDraftSchema,
} from '@openagentinbox/core'
import { createServerFn } from '@tanstack/react-start'
import { requireWebSession } from './session.server'

export const listDrafts = createServerFn().validator(draftListSchema).handler(async ({ data }) => {
  const { actor, drafts } = await requireWebSession()
  return drafts.list(actor, data)
})

export const listInboxDrafts = createServerFn().validator(inboxDraftListSchema).handler(async ({ data }) => {
  const { actor, drafts } = await requireWebSession()
  return drafts.listInboxDrafts(actor, data)
})

export const getDraft = createServerFn().validator(draftLocatorSchema).handler(async ({ data }) => {
  const { actor, drafts } = await requireWebSession()
  return drafts.get(actor, data)
})

export const createDraft = createServerFn({ method: 'POST' }).validator(createDraftSchema).handler(async ({ data }) => {
  const { actor, drafts } = await requireWebSession()
  return drafts.create(actor, data)
})

export const updateDraft = createServerFn({ method: 'POST' }).validator(updateDraftSchema).handler(async ({ data }) => {
  const { actor, drafts } = await requireWebSession()
  return drafts.update(actor, data)
})

export const deleteDraft = createServerFn({ method: 'POST' }).validator(draftLocatorSchema).handler(async ({ data }) => {
  const { actor, drafts } = await requireWebSession()
  await drafts.remove(actor, data)
  return { deleted: true }
})

export const sendDraft = createServerFn({ method: 'POST' }).validator(sendDraftSchema).handler(async ({ data }) => {
  const { actor, drafts } = await requireWebSession()
  return drafts.send(actor, data)
})

export const scheduleDraft = createServerFn({ method: 'POST' }).validator(scheduleDraftSchema).handler(async ({ data }) => {
  const { actor, drafts } = await requireWebSession()
  return drafts.schedule(actor, data)
})

export const listScheduledMessages = createServerFn().validator(draftListSchema).handler(async ({ data }) => {
  const { actor, drafts } = await requireWebSession()
  return drafts.listScheduled(actor, data)
})

export const listInboxScheduledMessages = createServerFn().validator(inboxDraftListSchema).handler(async ({ data }) => {
  const { actor, drafts } = await requireWebSession()
  return drafts.listInboxScheduledMessages(actor, data)
})

export const rescheduleMessage = createServerFn({ method: 'POST' }).validator(rescheduleDraftSchema).handler(async ({ data }) => {
  const { actor, drafts } = await requireWebSession()
  return drafts.reschedule(actor, data)
})

export const cancelScheduledMessage = createServerFn({ method: 'POST' }).validator(scheduleLocatorSchema)
  .handler(async ({ data }) => {
    const { actor, drafts } = await requireWebSession()
    return drafts.cancel(actor, data)
  })
