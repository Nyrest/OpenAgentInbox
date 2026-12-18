import {
  automationSchema, mailIdSchema, previewAutomationSchema, reorderAutomationsSchema, updateAutomationSchema, visibleInboxPredicate,
} from '@openagentinbox/core'
import { inboxes } from '@openagentinbox/db'
import { paginationSchema } from '@openagentinbox/shared'
import { createServerFn } from '@tanstack/react-start'
import { requireWebSession } from './session.server'
import { z } from 'zod'

const workspace = z.strictObject({ organizationId: mailIdSchema })
const item = workspace.extend({ id: mailIdSchema })

// Use the same grant predicate as AutomationService.access, once per workspace.
export const manageableAutomationInboxes = createServerFn().validator(workspace).handler(async ({ data }) => {
  const { actor, authz, db } = await requireWebSession()
  await authz.requireOrganization(actor, data.organizationId, undefined, 'automations:manage')
  const rows = await db.select({ id: inboxes.id }).from(inboxes)
    .where(visibleInboxPredicate(actor, data.organizationId, 'manage'))
  return rows.map(row => row.id)
})

export const hasDecisionModel = createServerFn().validator(workspace).handler(async ({ data }) => {
  const { actor, automations } = await requireWebSession()
  return automations.hasDecisionModel(actor, data.organizationId)
})

export const listAutomations = createServerFn().validator(workspace.extend({ inboxId: mailIdSchema.optional() }))
  .handler(async ({ data }) => {
    const { actor, automations } = await requireWebSession()
    return automations.list(actor, data.organizationId, data.inboxId)
  })

export const getAutomation = createServerFn().validator(item).handler(async ({ data }) => {
  const { actor, automations } = await requireWebSession()
  return automations.get(actor, data.organizationId, data.id)
})

export const createAutomation = createServerFn({ method: 'POST' }).validator(workspace.extend({ automation: automationSchema }))
  .handler(async ({ data }) => {
    const { actor, automations } = await requireWebSession()
    return automations.create(actor, data.organizationId, data.automation)
  })

export const updateAutomation = createServerFn({ method: 'POST' }).validator(item.extend({ changes: updateAutomationSchema }))
  .handler(async ({ data }) => {
    const { actor, automations } = await requireWebSession()
    return automations.update(actor, data.organizationId, data.id, data.changes)
  })

export const deleteAutomation = createServerFn({ method: 'POST' }).validator(item).handler(async ({ data }) => {
  const { actor, automations } = await requireWebSession()
  await automations.remove(actor, data.organizationId, data.id)
})

export const reorderAutomations = createServerFn({ method: 'POST' }).validator(workspace.extend(reorderAutomationsSchema.shape))
  .handler(async ({ data }) => {
    const { actor, automations } = await requireWebSession()
    await automations.reorder(actor, data.organizationId, { ids: data.ids })
  })

export const previewAutomation = createServerFn({ method: 'POST' }).validator(workspace.extend(previewAutomationSchema.shape))
  .handler(async ({ data: { organizationId, ...input } }) => {
    const { actor, automations } = await requireWebSession()
    return automations.preview(actor, organizationId, input)
  })

export const listAutomationRuns = createServerFn().validator(item.extend(paginationSchema.shape))
  .handler(async ({ data: { organizationId, id, ...page } }) => {
    const { actor, automations } = await requireWebSession()
    return automations.runs(actor, organizationId, id, page)
  })
