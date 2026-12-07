import { notificationIdsSchema } from '@openagentinbox/core'
import { paginationSchema } from '@openagentinbox/shared'
import { createServerFn } from '@tanstack/react-start'
import { requireWebSession } from './session.server'

export const listNotifications = createServerFn()
  .validator(paginationSchema)
  .handler(async ({ data }) => {
    const { actor, notifications } = await requireWebSession()
    return notifications.list(actor, data)
  })

export const getUnreadNotificationCount = createServerFn().handler(async () => {
  const { actor, notifications } = await requireWebSession()
  return notifications.unreadCount(actor)
})

export const markNotificationsRead = createServerFn({ method: 'POST' })
  .validator(notificationIdsSchema)
  .handler(async ({ data }) => {
    const { actor, notifications } = await requireWebSession()
    await notifications.markRead(actor, data.ids)
  })

export const markAllNotificationsRead = createServerFn({ method: 'POST' }).handler(async () => {
  const { actor, notifications } = await requireWebSession()
  await notifications.markAllRead(actor)
})
