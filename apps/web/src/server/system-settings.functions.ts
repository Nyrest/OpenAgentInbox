import { systemSettingsSchema } from '@openagentinbox/core'
import { createServerFn } from '@tanstack/react-start'
import { requireWebSession } from './session.server'

export const getSystemSettings = createServerFn().handler(async () => {
  const { config } = await requireWebSession()
  return config.getSystemSettings()
})

export const updateSystemSettings = createServerFn({ method: 'POST' })
  .validator(systemSettingsSchema)
  .handler(async ({ data }) => {
    const { actor, config } = await requireWebSession()
    return config.updateSystemSettings(actor, data)
  })
