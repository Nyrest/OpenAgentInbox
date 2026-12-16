import {
  createSubscriptionSchema, eventListSchema, mcpSubscriptionListSchema, renewSubscriptionSchema, subscriptionListSchema,
  subscriptionLocatorSchema, webhookDeliveryListSchema,
} from '@openagentinbox/core'
import { createServerFn } from '@tanstack/react-start'
import { requireWebSession } from './session.server'

export const listEvents = createServerFn().validator(eventListSchema).handler(async ({ data }) => {
  const { actor, events } = await requireWebSession()
  return events.listEvents(actor, data)
})

export const listEventSubscriptions = createServerFn().validator(subscriptionListSchema).handler(async ({ data }) => {
  const { actor, events } = await requireWebSession()
  return events.listSubscriptions(actor, data)
})

export const listMcpEventSubscriptions = createServerFn().validator(mcpSubscriptionListSchema).handler(async ({ data }) => {
  const { actor, events } = await requireWebSession()
  return events.listMcpSubscriptions(actor, data)
})

export const hasActiveMcpSubscription = createServerFn().validator(mcpSubscriptionListSchema.pick({ organizationId: true }))
  .handler(async ({ data }) => {
    const { actor, events } = await requireWebSession()
    return events.hasActiveMcpSubscription(actor, data.organizationId)
  })

export const revokeMcpEventSubscription = createServerFn({ method: 'POST' }).validator(subscriptionLocatorSchema)
  .handler(async ({ data }) => {
    const { actor, events } = await requireWebSession()
    return events.revokeMcpSubscription(actor, data)
  })

export const createEventSubscription = createServerFn({ method: 'POST' }).validator(createSubscriptionSchema).handler(async ({ data }) => {
  const { actor, events } = await requireWebSession()
  return events.createSubscription(actor, data)
})

export const renewEventSubscription = createServerFn({ method: 'POST' }).validator(renewSubscriptionSchema).handler(async ({ data }) => {
  const { actor, events } = await requireWebSession()
  return events.renewSubscription(actor, data)
})

export const revokeEventSubscription = createServerFn({ method: 'POST' }).validator(subscriptionLocatorSchema).handler(async ({ data }) => {
  const { actor, events } = await requireWebSession()
  return events.revokeSubscription(actor, data)
})

export const listWebhookDeliveries = createServerFn().validator(webhookDeliveryListSchema).handler(async ({ data }) => {
  const { actor, events } = await requireWebSession()
  return events.listWebhookDeliveries(actor, data)
})
