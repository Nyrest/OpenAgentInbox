import { inboxFilterDeleteSchema, inboxFilterListSchema, inboxFilterSaveSchema } from '@openagentinbox/core'
import { createServerFn } from '@tanstack/react-start'
import { requireWebSession } from './session.server'

export const listInboxFilters = createServerFn()
  .validator(inboxFilterListSchema)
  .handler(async ({ data }) => {
    const { actor, inboxFilters } = await requireWebSession()
    return inboxFilters.list(actor, data)
  })

export const saveInboxFilter = createServerFn({ method: 'POST' })
  .validator(inboxFilterSaveSchema)
  .handler(async ({ data }) => {
    const { actor, inboxFilters } = await requireWebSession()
    return inboxFilters.save(actor, data)
  })

export const deleteInboxFilter = createServerFn({ method: 'POST' })
  .validator(inboxFilterDeleteSchema)
  .handler(async ({ data }) => {
    const { actor, inboxFilters } = await requireWebSession()
    await inboxFilters.remove(actor, data)
    return { ok: true as const }
  })
