import { aiSetupStepSchema, providerSettingsInputSchema, setupStepSchema } from '@openagentinbox/shared'
import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { requireWebSession } from './session.server'

const setupStepInput = z.strictObject({ step: setupStepSchema })
const configInput = z.strictObject({ step: aiSetupStepSchema, settings: providerSettingsInputSchema })

export const getSetupState = createServerFn().handler(async () => {
  const { actor, auth, config } = await requireWebSession()
  const [state, publicOrigin] = await Promise.all([
    config.getSetup(actor),
    config.publicOrigin(String(auth.options.baseURL)),
  ])
  return { state, publicOrigin }
})

export const saveSetupStep = createServerFn({ method: 'POST' })
  .validator(configInput)
  .handler(async ({ data }) => {
    const { actor, config } = await requireWebSession()
    return config.saveStep(actor, data.step, data.settings)
  })

export const skipSetupStep = createServerFn({ method: 'POST' })
  .validator(setupStepInput)
  .handler(async ({ data }) => {
    const { actor, config } = await requireWebSession()
    return config.skipStep(actor, data.step)
  })

export const testSetupConnection = createServerFn({ method: 'POST' })
  .validator(configInput)
  .handler(async ({ data }) => {
    const { actor, config } = await requireWebSession()
    return config.testConnection(actor, data.step, data.settings)
  })
