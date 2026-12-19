import { backgroundJobs, providerConnections, type Db } from "@openagentinbox/db";
import { WORKER_VERSION } from "@openagentinbox/providers";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";

// A process from the previous release cannot claim or suppress this release's upgrade.
export const CLOUDFLARE_WORKER_JOB = `cloudflare.worker.reconcile.${WORKER_VERSION}`;

/** Startup discovers old deployments. A deliberate recheck can also detect remote drift or retry a repair. */
export async function enqueueCloudflareWorkers(db: Db, connection?: { organizationId: string; id: string }) {
  const rows = await db.select({ id: providerConnections.id, organizationId: providerConnections.organizationId })
    .from(providerConnections).where(and(
      eq(providerConnections.driver, "cloudflare"), eq(providerConnections.enabled, true), isNull(providerConnections.archivedAt),
      sql`${providerConnections.capabilities}->>'receive' = 'true'`,
      connection ? and(eq(providerConnections.organizationId, connection.organizationId), eq(providerConnections.id, connection.id))
        : sql`${providerConnections.encryptedConfig}->>'workerVersion' is distinct from ${WORKER_VERSION}`,
    ));
  for (const { id, organizationId } of rows) {
    await db.insert(backgroundJobs).values({
      jobType: CLOUDFLARE_WORKER_JOB, organizationId, idempotencyKey: id, maxAttempts: 3,
      payload: { providerId: id, version: WORKER_VERSION },
    }).onConflictDoUpdate({
      target: [backgroundJobs.organizationId, backgroundJobs.jobType, backgroundJobs.idempotencyKey],
      set: {
        payload: { providerId: id, version: WORKER_VERSION },
        status: "pending", attempts: 0, lastError: null, updatedAt: sql`now()`, runAt: sql`now()`,
      },
      setWhere: inArray(backgroundJobs.status, ["completed", "failed"]),
    });
  }
}
