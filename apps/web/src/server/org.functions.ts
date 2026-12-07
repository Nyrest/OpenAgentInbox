import { createInvitationSchema, createOrganizationSchema, InvitationConflictError, organizationInvitationToken, updateOrganizationSchema } from '@openagentinbox/core'
import { AppError, ForbiddenError, NotFoundError, orgRoleSchema, type ErrorCode } from '@openagentinbox/shared'
import { createServerFn } from '@tanstack/react-start'
import { getRequest, setResponseHeader } from '@tanstack/react-start/server'
import { z } from 'zod'
import type { Auth } from '../lib/auth'
import { getWebRuntime } from '../lib/runtime.server'
import { requireWebSession } from './session.server'

const id = z.string().min(1).max(128)
const organizationInput = z.strictObject({ organizationId: id })
const memberInput = organizationInput.extend({ memberId: id })
const invitationInput = z.strictObject({ invitationId: id })
const invitationTokenInput = z.strictObject({ token: z.string().min(1).max(172) })
const createInvitationInput = organizationInput.extend({ invitation: createInvitationSchema })

type CreateInvitationResult =
  | { ok: true; url: string }
  | { ok: false; code: InvitationConflictError['reason'] | 'invalid_email' | ErrorCode }

function invitationLink(auth: Auth, invitationId: string) {
  const url = new URL('/invite', auth.options.baseURL as string)
  url.hash = organizationInvitationToken(invitationId, auth.options.secret!)
  return url.href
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
  .validator((input: z.input<typeof createInvitationInput>) => createInvitationInput.safeParse(input))
  .handler(async ({ data }): Promise<CreateInvitationResult> => {
    try {
      const { actor, auth, organizations } = await requireWebSession()
      if (!data.success) {
        const invalidEmail = data.error.issues.some(({ path }) => path[0] === 'invitation' && path[1] === 'email')
        return { ok: false, code: invalidEmail ? 'invalid_email' : 'validation_error' }
      }
      const created = await organizations.createInvitation(actor, data.data.organizationId, data.data.invitation)
      return { ok: true, url: invitationLink(auth, created.id) }
    } catch (error) {
      if (error instanceof InvitationConflictError) return { ok: false, code: error.reason }
      return { ok: false, code: error instanceof AppError ? error.code : 'internal_error' }
    }
  })

export const getInvitationLink = createServerFn({ method: 'POST' })
  .validator(organizationInput.extend(invitationInput.shape))
  .handler(async ({ data }) => {
    const { actor, auth, organizations } = await requireWebSession()
    const target = await organizations.invitationForManager(actor, data.organizationId, data.invitationId)
    return invitationLink(auth, target.id)
  })

export const getInvitedUserLink = createServerFn({ method: 'POST' })
  .validator(invitationInput)
  .handler(async ({ data }) => {
    const { actor, auth, organizations } = await requireWebSession()
    try {
      const target = await organizations.invitationForRecipient(actor, data.invitationId)
      return invitationLink(auth, target.id)
    } catch (error) {
      if (error instanceof NotFoundError) return null
      throw error
    }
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
