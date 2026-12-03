import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { resolveAvatar } from '../lib/avatar.server'
import { requireWebSession } from './session.server'

export const getEnhancedAvatar = createServerFn({ method: 'POST' })
  .validator(z.strictObject({ email: z.email().max(254) }))
  .handler(async ({ data }) => {
    const { actor, config, storage } = await requireWebSession()
    const { enhancedAvatar } = await config.getSystemSettings()
    if (!enhancedAvatar || !actor.userId) return { src: null, expiresAt: 0 }
    return resolveAvatar(storage, data.email, actor.userId)
  })
