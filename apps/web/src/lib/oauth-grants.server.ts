import type { AuthzService } from '@openagentinbox/core'
import { oauthAccessToken, oauthConsent, oauthRefreshToken, verification, type Db } from '@openagentinbox/db'
import { NotFoundError, type ActorContext } from '@openagentinbox/shared'
import { and, eq, gt, inArray, isNull, like, sql } from 'drizzle-orm'
import { withOAuthGrantLock } from './oauth-grant-transaction.server'

export async function revokeAccountOAuthGrant(db: Db, authz: AuthzService, actor: ActorContext, grantId: string) {
  await withOAuthGrantLock(db, async (tx) => {
    const { id: userId } = await authz.requireSessionActor(actor, tx)
    const grantScope = and(eq(oauthConsent.id, grantId), eq(oauthConsent.userId, userId))
    const [grant] = await tx.select().from(oauthConsent).where(grantScope).for('update')
    if (!grant) throw new NotFoundError()
    const now = new Date()
    const refreshReference = grant.referenceId === null ? isNull(oauthRefreshToken.referenceId) : eq(oauthRefreshToken.referenceId, grant.referenceId)
    const accessReference = grant.referenceId === null ? isNull(oauthAccessToken.referenceId) : eq(oauthAccessToken.referenceId, grant.referenceId)
    await tx.update(oauthRefreshToken).set({ revoked: now, rotationReplayResponse: null, rotationReplayExpiresAt: null })
      .where(and(eq(oauthRefreshToken.userId, userId), eq(oauthRefreshToken.clientId, grant.clientId), refreshReference))
    await tx.update(oauthAccessToken).set({ revoked: now })
      .where(and(eq(oauthAccessToken.userId, userId), eq(oauthAccessToken.clientId, grant.clientId), accessReference))
    // Better Auth stores pending codes as verification values in this version. Match their complete grant binding.
    const pending = await tx.select({ id: verification.id, value: verification.value }).from(verification)
      .where(and(
        gt(verification.expiresAt, now), like(verification.value, '{"type":"authorization_code",%'),
        sql`strpos(${verification.value}, ${JSON.stringify(userId)}) > 0`,
      ))
    const codes = pending.filter(({ value }) => {
      try {
        const code = JSON.parse(value) as { userId?: string; referenceId?: string; query?: { client_id?: string } }
        return code.userId === userId && (code.referenceId ?? null) === grant.referenceId && code.query?.client_id === grant.clientId
      } catch {
        // Better Auth rejects values that cannot be parsed as codes.
        return false
      }
    }).map(({ id }) => id)
    if (codes.length > 0) await tx.delete(verification).where(inArray(verification.id, codes))
    await tx.delete(oauthConsent).where(grantScope)
  })
  return { revoked: true }
}
