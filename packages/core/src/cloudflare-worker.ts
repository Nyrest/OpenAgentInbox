import { backgroundJobs, providerConnections, type Db } from "@openagentinbox/db";
import { WORKER_VERSION } from "@openagentinbox/providers";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";

// Version the job protocol separately so older workers cannot consume address changes.
export const CLOUDFLARE_WORKER_JOB = `cloudflare.worker.reconcile.v2.${WORKER_VERSION}`;

/** Startup discovers old deployments. A deliberate recheck can also detect remote drift or retry a repair. */
export async function enqueueCloudflareWorkers(db: Pick<Db, "select" | "insert">,
  request?: { organizationId: string; id: string; authorizedOrigin?: string } | { authorizedOrigin: string }) {
  const connection = request && "id" in request ? request : undefined;
  // Startup and automatic checks must never let a staging database copy repoint production Workers.
  const authorizedOrigin = request?.authorizedOrigin;
  const rows = await db.select({ id: providerConnections.id, organizationId: providerConnections.organizationId })
    .from(providerConnections).where(and(
      eq(providerConnections.driver, "cloudflare"), eq(providerConnections.enabled, true), isNull(providerConnections.archivedAt),
      sql`${providerConnections.capabilities}->>'receive' = 'true'`,
      connection ? and(eq(providerConnections.organizationId, connection.organizationId), eq(providerConnections.id, connection.id))
        : request ? undefined
        : sql`${providerConnections.encryptedConfig}->>'workerVersion' is distinct from ${WORKER_VERSION}`,
    ));
  for (const { id, organizationId } of rows) {
    const payload = { providerId: id, version: WORKER_VERSION, ...(authorizedOrigin && { authorizedOrigin }) };
    // A running upgrade or earlier edit must not suppress a new address change.
    const idempotencyKey = !authorizedOrigin ? id : connection ? `recheck:${id}:${authorizedOrigin}` : null;
    await db.insert(backgroundJobs).values({
      jobType: CLOUDFLARE_WORKER_JOB, organizationId, idempotencyKey, maxAttempts: 3, payload,
    }).onConflictDoUpdate({
      target: [backgroundJobs.organizationId, backgroundJobs.jobType, backgroundJobs.idempotencyKey],
      set: {
        payload,
        status: "pending", attempts: 0, lastError: null, updatedAt: sql`now()`, runAt: sql`now()`,
      },
      setWhere: inArray(backgroundJobs.status, ["completed", "failed"]),
    });
  }
}
