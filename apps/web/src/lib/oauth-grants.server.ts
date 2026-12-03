import type { AuthzService } from '@openagentinbox/core'
import { oauthAccessToken, oauthConsent, oauthRefreshToken, type Db } from '@openagentinbox/db'
import { NotFoundError, type ActorContext } from '@openagentinbox/shared'
import { and, eq, isNull } from 'drizzle-orm'

export async function revokeAccountOAuthGrant(db: Db, authz: AuthzService, actor: ActorContext, grantId: string) {
  await db.transaction(async (tx) => {
    const { id: userId } = await authz.requireSessionActor(actor, tx)
    const grantScope = and(eq(oauthConsent.id, grantId), eq(oauthConsent.userId, userId))
    const [grant] = await tx.select().from(oauthConsent).where(grantScope).for('update')
    if (!grant) throw new NotFoundError()
    const now = new Date()
    const refreshReference = grant.referenceId ? eq(oauthRefreshToken.referenceId, grant.referenceId) : isNull(oauthRefreshToken.referenceId)
    const accessReference = grant.referenceId ? eq(oauthAccessToken.referenceId, grant.referenceId) : isNull(oauthAccessToken.referenceId)
    await tx.update(oauthRefreshToken).set({ revoked: now, rotationReplayResponse: null, rotationReplayExpiresAt: null })
      .where(and(eq(oauthRefreshToken.userId, userId), eq(oauthRefreshToken.clientId, grant.clientId), refreshReference))
    await tx.update(oauthAccessToken).set({ revoked: now })
      .where(and(eq(oauthAccessToken.userId, userId), eq(oauthAccessToken.clientId, grant.clientId), accessReference))
    await tx.delete(oauthConsent).where(grantScope)
  })
  return { revoked: true }
}
