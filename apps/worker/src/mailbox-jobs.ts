import type { MessageService, ProviderService } from "@openagentinbox/core";
import { backgroundJobs, inboxes, providerConnections, syncCursors, type Db } from "@openagentinbox/db";
import { createInboundProvider } from "@openagentinbox/providers";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import type { JobHandler } from "./runner";

const metricJob = "metrics_reconcile";
const pollJob = { imap: "imap_idle_manager", pop3: "pop3_poll" } as const;

export async function ensureMailboxJobs(db: Db): Promise<void> {
  const assignments = await db.select({
    inboxId: inboxes.id,
    organizationId: inboxes.organizationId,
    providerId: providerConnections.id,
    driver: providerConnections.driver,
  }).from(inboxes).innerJoin(providerConnections, and(
    eq(providerConnections.id, inboxes.inboundProviderId),
    eq(providerConnections.organizationId, inboxes.organizationId),
  )).where(and(
    eq(inboxes.active, true), eq(providerConnections.direction, "inbound"),
    eq(providerConnections.enabled, true), inArray(providerConnections.driver, ["imap", "pop3"]),
  ));
  if (assignments.length) {
    await db.insert(backgroundJobs).values(assignments.map(({ inboxId, organizationId, providerId, driver }) => ({
      organizationId,
      jobType: driver === "imap" ? pollJob.imap : pollJob.pop3,
      idempotencyKey: `${inboxId}:${providerId}`,
      payload: { inboxId, providerId },
    }))).onConflictDoUpdate({
      target: [backgroundJobs.organizationId, backgroundJobs.jobType, backgroundJobs.idempotencyKey],
      set: { status: "pending", attempts: 0, runAt: sql`now()`, updatedAt: sql`now()` },
      setWhere: eq(backgroundJobs.status, "completed"),
    });
  }
  await db.insert(backgroundJobs).values({
    jobType: metricJob, payload: {}, idempotencyKey: "delivery-correlation",
  }).onConflictDoNothing();
}

export function createMailboxHandlers(db: Db, providers: ProviderService, messages: MessageService) {
  const run: JobHandler = async (job, signal) => {
    const { inboxId, providerId } = job.payload;
    const org = job.organizationId;
    if (!org || typeof inboxId !== "string" || typeof providerId !== "string") throw new Error("Invalid mailbox job");
    const [assignment] = await db.select({ id: inboxes.id }).from(inboxes)
      .innerJoin(providerConnections, eq(providerConnections.id, inboxes.inboundProviderId))
      .where(and(
        eq(inboxes.id, inboxId), eq(inboxes.organizationId, org), eq(inboxes.active, true),
        eq(providerConnections.id, providerId), eq(providerConnections.direction, "inbound"),
        eq(providerConnections.enabled, true),
      ));
    if (!assignment) return;

    const settings = await providers.getRuntimeConnection(org, providerId, "inbound");
    if (settings.direction !== "inbound") return;
    const adapter = createInboundProvider(settings.driver, settings.fields);
    if (!adapter.poll) return;

    const source = adapter.driver;
    const [stored] = await db.select({ cursor: syncCursors.cursor }).from(syncCursors)
      .where(and(eq(syncCursors.inboxId, inboxId), eq(syncCursors.providerConnectionId, providerId), eq(syncCursors.source, source)));
    signal.throwIfAborted();
    const result = await adapter.poll(stored?.cursor ?? {}, signal);
    for (const message of result.messages) {
      signal.throwIfAborted();
      await messages.ingest({
        inboxId, providerConnectionId: providerId, providerMessageKey: message.key,
        raw: message.raw, envelopeSender: message.sender, originalRaw: message.originalRaw,
      });
    }
    signal.throwIfAborted();
    await db.transaction(async (tx) => {
      const [claim] = await tx.select({ id: backgroundJobs.id }).from(backgroundJobs).where(and(
        eq(backgroundJobs.id, job.id), eq(backgroundJobs.lockToken, job.lockToken), gt(backgroundJobs.leaseExpiresAt, sql`now()`),
      )).for("update");
      if (!claim) throw new Error("Mailbox lease expired");
      await tx.insert(syncCursors).values({
        organizationId: org, inboxId, providerConnectionId: providerId, source, cursor: result.cursor,
      }).onConflictDoUpdate({
        target: [syncCursors.inboxId, syncCursors.providerConnectionId, syncCursors.source],
        set: { cursor: result.cursor, updatedAt: new Date() },
      });
    });

    if (job.jobType === pollJob.imap && adapter.capabilities.supportsIdle && adapter.waitForChanges) {
      const timeout = AbortSignal.timeout(20_000);
      try {
        await adapter.waitForChanges(AbortSignal.any([signal, timeout]));
        return { repeatAt: new Date(Date.now() + 2000) };
      } catch {
        signal.throwIfAborted();
      }
    }
    return { repeatAt: new Date(Date.now() + (adapter.driver === "imap" ? 15_000 : 60_000)) };
  };
  return { imap_poll: run, [pollJob.imap]: run, [pollJob.pop3]: run };
}
