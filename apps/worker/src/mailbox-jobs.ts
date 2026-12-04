import type { MessageService, ProviderService } from "@openagentinbox/core";
import { backgroundJobs, inboxes, providerConnections, syncCursors, type Db } from "@openagentinbox/db";
import { createInboundProvider } from "@openagentinbox/providers";
import { and, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { JobHandler } from "./runner";

const metricJob = "metrics_reconcile";
const pollJob = { imap: "imap_idle_manager", pop3: "pop3_poll" } as const;
const exclusiveAssignment = sql`not exists (
  select 1 from ${inboxes} as other_inbox
  where other_inbox.organization_id = ${inboxes.organizationId}
    and (
      other_inbox.inbound_provider_id = ${providerConnections.id}
      or (other_inbox.inbound_provider_id is null and ${providerConnections.isDefault})
    )
    and other_inbox.active and other_inbox.id <> ${inboxes.id}
)`;
const recurringJobReset = {
  status: "pending" as const, attempts: 0, lastError: null, runAt: sql`now()`, updatedAt: sql`now()`,
};
const readyToRestart = or(eq(backgroundJobs.status, "completed"), and(
  eq(backgroundJobs.status, "failed"), lte(backgroundJobs.runAt, sql`now()`),
  lte(backgroundJobs.updatedAt, sql`now() - interval '1 minute'`),
));

export async function ensureMailboxJobs(db: Db): Promise<void> {
  const assignments = await db.select({
    inboxId: inboxes.id,
    organizationId: inboxes.organizationId,
    providerId: providerConnections.id,
    driver: providerConnections.driver,
  }).from(inboxes).innerJoin(providerConnections, and(
    eq(providerConnections.organizationId, inboxes.organizationId),
    or(
      eq(providerConnections.id, inboxes.inboundProviderId),
      and(isNull(inboxes.inboundProviderId), eq(providerConnections.isDefault, true)),
    ),
  )).where(and(
    eq(inboxes.active, true), eq(providerConnections.direction, "inbound"),
    eq(providerConnections.enabled, true), inArray(providerConnections.driver, ["imap", "pop3"]), exclusiveAssignment,
  ));
  if (assignments.length) {
    await db.insert(backgroundJobs).values(assignments.map(({ inboxId, organizationId, providerId, driver }) => ({
      organizationId,
      jobType: driver === "imap" ? pollJob.imap : pollJob.pop3,
      idempotencyKey: `${inboxId}:${providerId}`,
      payload: { inboxId, providerId },
    }))).onConflictDoUpdate({
      target: [backgroundJobs.organizationId, backgroundJobs.jobType, backgroundJobs.idempotencyKey],
      set: recurringJobReset,
      setWhere: readyToRestart,
    });
  }
  await db.insert(backgroundJobs).values({
    jobType: metricJob, payload: {}, idempotencyKey: "delivery-correlation",
  }).onConflictDoUpdate({
    target: [backgroundJobs.jobType, backgroundJobs.idempotencyKey],
    targetWhere: isNull(backgroundJobs.organizationId),
    set: recurringJobReset,
    setWhere: readyToRestart,
  });
}

export function createMailboxHandlers(db: Db, providers: ProviderService, messages: MessageService) {
  const run: JobHandler = async (job, signal) => {
    const { inboxId, providerId } = job.payload;
    const org = job.organizationId;
    if (!org || typeof inboxId !== "string" || typeof providerId !== "string") throw new Error("Invalid mailbox job");
    const [assignment] = await db.select({ id: inboxes.id }).from(inboxes)
      .innerJoin(providerConnections, and(
        eq(providerConnections.organizationId, inboxes.organizationId),
        or(
          eq(providerConnections.id, inboxes.inboundProviderId),
          and(isNull(inboxes.inboundProviderId), eq(providerConnections.isDefault, true)),
        ),
      ))
      .where(and(
        eq(inboxes.id, inboxId), eq(inboxes.organizationId, org), eq(inboxes.active, true),
        eq(providerConnections.id, providerId), eq(providerConnections.direction, "inbound"),
        eq(providerConnections.enabled, true), exclusiveAssignment,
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
    if (result.skippedCount) {
      console.warn(JSON.stringify({ event: "mailbox.message_limit_exceeded", inboxId, providerId, count: result.skippedCount }));
      return { repeatAt: new Date(Date.now() + 2000) };
    }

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
  return {
    imap: { imap_poll: run, [pollJob.imap]: run },
    pop3: { [pollJob.pop3]: run },
  };
}
