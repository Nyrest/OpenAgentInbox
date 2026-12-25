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
    const { actor, auth, config } = await requireWebSession()
    return config.updateSystemSettings(actor, data, String(auth.options.baseURL))
  })
