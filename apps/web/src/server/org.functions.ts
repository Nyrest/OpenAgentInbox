import { createInvitationSchema, createOrganizationSchema, updateOrganizationSchema } from '@openagentinbox/core'
import { orgRoleSchema } from '@openagentinbox/shared'
import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { requireWebSession } from './session.server'

const id = z.string().min(1).max(128)
const organizationInput = z.strictObject({ organizationId: id })
const memberInput = organizationInput.extend({ memberId: id })
const invitationInput = z.strictObject({ invitationId: id })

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
    const { actor, organizations } = await requireWebSession()
    return organizations.createInvitation(actor, data.organizationId, data.invitation)
  })

export const revokeOrganizationInvitation = createServerFn({ method: 'POST' })
  .validator(organizationInput.extend(invitationInput.shape))
  .handler(async ({ data }) => {
    const { actor, organizations } = await requireWebSession()
    await organizations.revokeInvitation(actor, data.organizationId, data.invitationId)
    return { revoked: true }
  })

export const acceptOrganizationInvitation = createServerFn({ method: 'POST' })
  .validator(invitationInput)
  .handler(async ({ data }) => {
    const { actor, organizations } = await requireWebSession()
    return organizations.acceptInvitation(actor, data.invitationId)
  })
