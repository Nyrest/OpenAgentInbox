import { aiModelSelectionSchema, aiProviderCatalogInputSchema, inboxMessageSearchSchema, searchQuerySchema } from '@openagentinbox/core'
import { createServerFn } from '@tanstack/react-start'
import { getRequest } from '@tanstack/react-start/server'
import { z } from 'zod'
import { requireWebSession } from './session.server'

export const searchMessages = createServerFn()
  .validator(searchQuerySchema.omit({ enhanced_search: true }))
  .handler(async ({ data }) => {
    const { actor, search } = await requireWebSession()
    return search.search(actor, { ...data, enhanced_search: true })
  })

export const searchInboxMessages = createServerFn().validator(inboxMessageSearchSchema).handler(async ({ data }) => {
  const { actor, search } = await requireWebSession()
  return search.searchInboxMessages(actor, data)
})

export const listAIProviders = createServerFn().handler(async () => {
  const { actor, search } = await requireWebSession()
  return search.listAIProviders(actor)
})

export const discoverAIModels = createServerFn({ method: 'POST' }).validator(aiProviderCatalogInputSchema).handler(async ({ data }) => {
  const { actor, search } = await requireWebSession()
  return search.discoverAIModels(actor, data, getRequest().signal)
})

export const saveAIModel = createServerFn({ method: 'POST' }).validator(aiModelSelectionSchema).handler(async ({ data }) => {
  const { actor, search } = await requireWebSession()
  return search.saveAIModel(actor, data)
})

export const testAIModel = createServerFn({ method: 'POST' }).validator(aiModelSelectionSchema).handler(async ({ data }) => {
  const { actor, search } = await requireWebSession()
  return search.testAIModel(actor, data)
})

export const removeAIProvider = createServerFn({ method: 'POST' })
  .validator(z.strictObject({ configId: z.string().min(1).max(128) }))
  .handler(async ({ data }) => {
    const { actor, search } = await requireWebSession()
    return search.removeAIProvider(actor, data.configId)
  })

export const getSearchIndexStatus = createServerFn().handler(async () => {
  const { actor, search } = await requireWebSession()
  return search.getStatus(actor)
})

export const reindexMail = createServerFn({ method: 'POST' }).handler(async () => {
  const { actor, search } = await requireWebSession()
  return search.reindex(actor)
})
