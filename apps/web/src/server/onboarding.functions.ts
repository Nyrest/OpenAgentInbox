import {
  connectMailAccountInputSchema, deliveryTestStatusInputSchema, detectMailDomainInputSchema,
  MailOnboardingService, startDeliveryTestInputSchema, startMailDomainInputSchema,
} from '@openagentinbox/core'
import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { requireWebSession } from './session.server'

const organization = z.strictObject({ organizationId: z.string().min(1).max(128) })

async function requireOnboardingSession() {
  const { actor, db, auth, authz, config, providers, providerSetup, domains, domainSetup, notifications, messages } = await requireWebSession()
  const onboarding = new MailOnboardingService(db, authz, providers, providerSetup, domains, domainSetup, notifications, messages, {
    publicOrigin: () => config.publicOrigin(String(auth.options.baseURL)),
  })
  return { actor, onboarding }
}

export const detectMailDomain = createServerFn()
  .validator(organization.extend(detectMailDomainInputSchema.shape))
  .handler(async ({ data }) => {
    const { actor, onboarding } = await requireOnboardingSession()
    return onboarding.detect(actor, data.organizationId, { domain: data.domain })
  })

export const connectMailAccount = createServerFn({ method: 'POST' })
  .validator(organization.extend({ input: connectMailAccountInputSchema }))
  .handler(async ({ data }) => {
    const { actor, onboarding } = await requireOnboardingSession()
    return onboarding.connectAccount(actor, data.organizationId, data.input)
  })

export const startMailDomain = createServerFn({ method: 'POST' })
  .validator(organization.extend({ input: startMailDomainInputSchema }))
  .handler(async ({ data }) => {
    const { actor, onboarding } = await requireOnboardingSession()
    return onboarding.start(actor, data.organizationId, data.input)
  })

export const startDeliveryTest = createServerFn({ method: 'POST' })
  .validator(organization.extend({ input: startDeliveryTestInputSchema }))
  .handler(async ({ data }) => {
    const { actor, onboarding } = await requireOnboardingSession()
    return onboarding.startDeliveryTest(actor, data.organizationId, data.input)
  })

export const getDeliveryTestStatus = createServerFn({ method: 'POST' })
  .validator(organization.extend({ input: deliveryTestStatusInputSchema }))
  .handler(async ({ data }) => {
    const { actor, onboarding } = await requireOnboardingSession()
    return onboarding.deliveryTestStatus(actor, data.organizationId, data.input)
  })
