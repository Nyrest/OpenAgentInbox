import { createInvitationSchema, createOrganizationSchema, organizationInvitationToken, sendSystemMail, updateOrganizationSchema } from '@openagentinbox/core'
import { createI18n, resolveLocale } from '@openagentinbox/i18n'
import { ForbiddenError, NotFoundError, orgRoleSchema } from '@openagentinbox/shared'
import { createServerFn } from '@tanstack/react-start'
import { getRequest, setResponseHeader } from '@tanstack/react-start/server'
import { z } from 'zod'
import { getWebRuntime } from '../lib/runtime.server'
import { requireWebSession } from './session.server'

const id = z.string().min(1).max(128)
const organizationInput = z.strictObject({ organizationId: id })
const memberInput = organizationInput.extend({ memberId: id })
const invitationInput = z.strictObject({ invitationId: id })
const invitationTokenInput = z.strictObject({ token: z.string().min(1).max(172) })

async function deliverInvitation(services: Awaited<ReturnType<typeof requireWebSession>>, organizationId: string, invitationId: string) {
  const { actor, organizations, auth, request, providers } = services
  const target = await organizations.invitationForDelivery(actor, organizationId, invitationId)
  const url = new URL('/invite', auth.options.baseURL as string)
  url.hash = organizationInvitationToken(target.id, auth.options.secret!)
  const i18n = createI18n(resolveLocale({
    profileLocale: target.locale,
    cookieHeader: request.headers.get('cookie') ?? undefined,
    acceptLanguage: request.headers.get('accept-language') ?? undefined,
  }))
  const organization = target.organizationName
  return sendSystemMail(providers, {
    to: target.email, idempotencyKey: invitationId,
    subject: i18n.t('invitation.emailSubject', { organization }),
    text: i18n.t('invitation.emailBody', { organization, url: url.href }),
  })
}

export const createOrganization = createServerFn({ method: 'POST' })
  .validator(createOrganizationSchema)
  .handler(async ({ data }) => {
    const { actor, organizations } = await requireWebSession()
    return organizations.create(actor, data)
  })

export const getOrganization = createServerFn()
  .validator(organizationInput)
  .handler(async ({ data }) => {
    const { actor, organizations } = await requireWebSession()
    return organizations.get(actor, data.organizationId)
  })

export const updateOrganization = createServerFn({ method: 'POST' })
  .validator(organizationInput.extend({ organization: updateOrganizationSchema }))
  .handler(async ({ data }) => {
    const { actor, organizations } = await requireWebSession()
    return organizations.update(actor, data.organizationId, data.organization)
  })

export const deleteOrganization = createServerFn({ method: 'POST' })
  .validator(organizationInput)
  .handler(async ({ data }) => {
    const { actor, organizations } = await requireWebSession()
    await organizations.remove(actor, data.organizationId)
    return { deleted: true }
  })

export const listOrganizationMembers = createServerFn()
  .validator(organizationInput)
  .handler(async ({ data }) => {
    const { actor, organizations } = await requireWebSession()
    return organizations.listMembers(actor, data.organizationId)
  })

export const updateOrganizationMember = createServerFn({ method: 'POST' })
  .validator(memberInput.extend({ role: orgRoleSchema }))
  .handler(async ({ data }) => {
    const { actor, organizations } = await requireWebSession()
    return organizations.updateMember(actor, data.organizationId, data.memberId, data.role)
  })

export const removeOrganizationMember = createServerFn({ method: 'POST' })
  .validator(memberInput)
  .handler(async ({ data }) => {
    const { actor, organizations } = await requireWebSession()
    await organizations.removeMember(actor, data.organizationId, data.memberId)
    return { removed: true }
  })

export const listOrganizationInvitations = createServerFn()
  .validator(organizationInput)
  .handler(async ({ data }) => {
    const { actor, organizations } = await requireWebSession()
    return organizations.listInvitations(actor, data.organizationId)
  })

export const createOrganizationInvitation = createServerFn({ method: 'POST' })
  .validator(organizationInput.extend({ invitation: createInvitationSchema }))
  .handler(async ({ data }) => {
    const services = await requireWebSession()
    const created = await services.organizations.createInvitation(services.actor, data.organizationId, data.invitation)
    const delivery = await deliverInvitation(services, data.organizationId, created.id)
    return { delivery }
  })

export const sendOrganizationInvitation = createServerFn({ method: 'POST' })
  .validator(organizationInput.extend(invitationInput.shape))
  .handler(async ({ data }) => {
    const services = await requireWebSession()
    return { delivery: await deliverInvitation(services, data.organizationId, data.invitationId) }
  })

export const revokeOrganizationInvitation = createServerFn({ method: 'POST' })
  .validator(organizationInput.extend(invitationInput.shape))
  .handler(async ({ data }) => {
    const { actor, organizations } = await requireWebSession()
    await organizations.revokeInvitation(actor, data.organizationId, data.invitationId)
    return { revoked: true }
  })

export const acceptOrganizationInvitation = createServerFn({ method: 'POST' })
  .validator(invitationTokenInput)
  .handler(async ({ data }) => {
    const { actor, auth, organizations } = await requireWebSession()
    return organizations.acceptSignedInvitation(actor, data.token, auth.options.secret!)
  })

export const getOrganizationInvitation = createServerFn({ method: 'POST' })
  .validator(invitationTokenInput)
  .handler(async ({ data }) => {
    setResponseHeader('Cache-Control', 'private, no-store')
    const { auth, organizations } = await getWebRuntime()
    try {
      const [target, session] = await Promise.all([
        organizations.invitationPreview(data.token, auth.options.secret!),
        auth.api.getSession({ headers: getRequest().headers, query: { disableCookieCache: true } }),
      ])
      return { ...target, signedIn: Boolean(session), matches: session?.user.email.toLowerCase() === target.email }
    } catch (error) {
      if (error instanceof NotFoundError) return null
      throw error
    }
  })

export const registerOrganizationInvitee = createServerFn({ method: 'POST' })
  .validator(invitationTokenInput.extend({ name: z.string().trim().min(1).max(120), password: z.string().min(1).max(128) }))
  .handler(async ({ data }) => {
    setResponseHeader('Cache-Control', 'private, no-store')
    const { auth, organizations } = await getWebRuntime()
    const secret = auth.options.secret!
    await organizations.invitationPreview(data.token, secret)
    const { password } = await auth.$context
    if (data.password.length < password.config.minPasswordLength || data.password.length > password.config.maxPasswordLength) {
      throw new ForbiddenError()
    }
    const passwordHash = await password.hash(data.password)
    await organizations.registerInvitedUser(data.token, secret, { name: data.name, passwordHash })
    return { registered: true }
  })
