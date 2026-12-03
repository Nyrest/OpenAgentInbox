import {
  createInboxSchema, inboxAccessRuleSchema, inboxAliasSchema, inboxAutomationRuleSchema,
  inboxMemberSchema, updateInboxSchema,
} from '@openagentinbox/core'
import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { requireWebSession } from './session.server'

const id = z.string().min(1).max(128)
const inbox = z.strictObject({ inboxId: id })
const rule = inbox.extend({ ruleId: id })

export const listInboxes = createServerFn()
  .validator(z.strictObject({ organizationId: id.optional() }))
  .handler(async ({ data }) => {
    const { actor, inboxes } = await requireWebSession()
    return inboxes.list(actor, data.organizationId)
  })

export const getInbox = createServerFn().validator(inbox).handler(async ({ data }) => {
  const { actor, inboxes } = await requireWebSession()
  return inboxes.get(actor, data.inboxId)
})

export const createInbox = createServerFn({ method: 'POST' })
  .validator(z.strictObject({ organizationId: id, inbox: createInboxSchema }))
  .handler(async ({ data }) => {
    const { actor, inboxes } = await requireWebSession()
    return inboxes.create(actor, data.organizationId, data.inbox)
  })

export const updateInbox = createServerFn({ method: 'POST' }).validator(inbox.extend({ changes: updateInboxSchema }))
  .handler(async ({ data }) => {
    const { actor, inboxes } = await requireWebSession()
    return inboxes.update(actor, data.inboxId, data.changes)
  })

export const deleteInbox = createServerFn({ method: 'POST' }).validator(inbox).handler(async ({ data }) => {
  const { actor, inboxes } = await requireWebSession()
  await inboxes.remove(actor, data.inboxId)
  return { deleted: true }
})

export const listInboxMembers = createServerFn().validator(inbox).handler(async ({ data }) => {
  const { actor, inboxes } = await requireWebSession()
  return inboxes.listMembers(actor, data.inboxId)
})

export const setInboxMember = createServerFn({ method: 'POST' }).validator(inbox.extend({ member: inboxMemberSchema }))
  .handler(async ({ data }) => {
    const { actor, inboxes } = await requireWebSession()
    return inboxes.setMember(actor, data.inboxId, data.member)
  })

export const removeInboxMember = createServerFn({ method: 'POST' }).validator(inbox.extend({ userId: id }))
  .handler(async ({ data }) => {
    const { actor, inboxes } = await requireWebSession()
    await inboxes.removeMember(actor, data.inboxId, data.userId)
    return { removed: true }
  })

export const listInboxAliases = createServerFn().validator(inbox).handler(async ({ data }) => {
  const { actor, inboxes } = await requireWebSession()
  return inboxes.listAliases(actor, data.inboxId)
})

export const addInboxAlias = createServerFn({ method: 'POST' }).validator(inbox.extend({ alias: inboxAliasSchema }))
  .handler(async ({ data }) => {
    const { actor, inboxes } = await requireWebSession()
    return inboxes.addAlias(actor, data.inboxId, data.alias)
  })

export const removeInboxAlias = createServerFn({ method: 'POST' }).validator(inbox.extend({ aliasId: id }))
  .handler(async ({ data }) => {
    const { actor, inboxes } = await requireWebSession()
    await inboxes.removeAlias(actor, data.inboxId, data.aliasId)
    return { removed: true }
  })

export const listInboxAccessRules = createServerFn().validator(inbox).handler(async ({ data }) => {
  const { actor, inboxes } = await requireWebSession()
  return inboxes.listAccessRules(actor, data.inboxId)
})

export const addInboxAccessRule = createServerFn({ method: 'POST' })
  .validator(inbox.extend({ rule: inboxAccessRuleSchema }))
  .handler(async ({ data }) => {
    const { actor, inboxes } = await requireWebSession()
    return inboxes.addAccessRule(actor, data.inboxId, data.rule)
  })

export const removeInboxAccessRule = createServerFn({ method: 'POST' }).validator(rule).handler(async ({ data }) => {
  const { actor, inboxes } = await requireWebSession()
  await inboxes.removeAccessRule(actor, data.inboxId, data.ruleId)
  return { removed: true }
})

export const listInboxAutomationRules = createServerFn().validator(inbox).handler(async ({ data }) => {
  const { actor, inboxes } = await requireWebSession()
  return inboxes.listAutomationRules(actor, data.inboxId)
})

export const addInboxAutomationRule = createServerFn({ method: 'POST' })
  .validator(inbox.extend({ rule: inboxAutomationRuleSchema }))
  .handler(async ({ data }) => {
    const { actor, inboxes } = await requireWebSession()
    return inboxes.addAutomationRule(actor, data.inboxId, data.rule)
  })

export const updateInboxAutomationRule = createServerFn({ method: 'POST' })
  .validator(rule.extend({ rule: inboxAutomationRuleSchema }))
  .handler(async ({ data }) => {
    const { actor, inboxes } = await requireWebSession()
    return inboxes.updateAutomationRule(actor, data.inboxId, data.ruleId, data.rule)
  })

export const removeInboxAutomationRule = createServerFn({ method: 'POST' }).validator(rule).handler(async ({ data }) => {
  const { actor, inboxes } = await requireWebSession()
  await inboxes.removeAutomationRule(actor, data.inboxId, data.ruleId)
  return { removed: true }
})
