import {
  ATTACHMENT_EXTRACT_JOB, AttachmentService, AuthzService, ConfigService, MAIL_AUTOMATION_JOB, MAIL_SEND_JOB,
  MessageService, MetricsService, ProviderService, SearchService, SEARCH_BACKFILL_JOB, SEARCH_INDEX_JOB, STORAGE_DELETE_JOB,
  WEBHOOK_DELIVERY_JOB, WebhookDeliveryService,
} from "@openagentinbox/core";
import { bootstrapInitialAdmin, createDbClient, runMigrations, type DbClient } from "@openagentinbox/db";
import { createOutboundProvider, type ProviderOptions } from "@openagentinbox/providers";
import { createAttachmentStorage } from "@openagentinbox/storage";
import { createAuth } from "@openagentinbox/web/auth";
import { createMailboxHandlers, ensureMailboxJobs } from "./mailbox-jobs";
import { createMaintenanceHandlers, ensurePlatformJobs, WEBHOOK_DISPATCH_JOB } from "./platform-jobs";
import { runJobs, wait, type JobHandler } from "./runner";

const noExternalCredentials = {
  verifySession: async () => null,
  verifyApiKey: async () => null,
  verifyOAuthToken: async () => null,
};

type WorkerOptions = {
  signal: AbortSignal;
  /** The caller owns any supplied database connection. */
  dbClient?: Pick<DbClient, "db">;
  outboundMailConnection?: ProviderOptions["mailConnection"];
  webhooks?: ConstructorParameters<typeof WebhookDeliveryService>[1];
};

export async function runWorker({ signal: shutdown, dbClient, outboundMailConnection, webhooks: webhookOptions }: WorkerOptions) {
  const client = dbClient ? { db: dbClient.db, close: async () => {} } : createDbClient();

  try {
    const { db } = client;
    await runMigrations(db);
    const { organizationId } = await bootstrapInitialAdmin(db, createAuth(db));
    const storage = createAttachmentStorage();
    await storage.checkReady();
    const authz = new AuthzService(db, noExternalCredentials);
    await new ConfigService(db, authz, { initialOrganizationId: organizationId }).initialize();
    const providers = new ProviderService(db, authz, { setupOrganizationId: organizationId });
    const messages = new MessageService(db, authz, storage);
    const attachments = new AttachmentService(db, authz, storage);
    const metrics = new MetricsService(db, authz);
    const search = new SearchService(db, authz);
    const webhooks = new WebhookDeliveryService(db, webhookOptions);
    const discover = async () => {
      try {
        await ensureMailboxJobs(db);
        await ensurePlatformJobs(db);
      } catch {
        console.error(JSON.stringify({ event: "worker.discovery_failed" }));
      }
    };
    await discover();
    console.log(JSON.stringify({ event: "worker.ready" }));

    const refreshMailboxJobs = async () => {
      while (!shutdown.aborted) {
        await wait(10_000, shutdown);
        if (!shutdown.aborted) await discover();
      }
    };
    const workerId = crypto.randomUUID();
    const { imap, pop3 } = createMailboxHandlers(db, providers, messages);
    // Each lane processes one claimed job at a time. A slow provider or document
    // cannot occupy the loop that sends mail or publishes events.
    const lanes: Record<string, JobHandler>[] = [
      {
        [MAIL_SEND_JOB]: (job, signal) => messages.processSend(job, async (connection) => {
          const settings = await providers.getRuntimeConnection(connection.organizationId, connection.id, "outbound");
          if (settings.direction !== "outbound") throw new Error("Outbound provider unavailable");
          return createOutboundProvider(settings.driver, settings.fields,
            settings.driver === "smtp" ? { mailConnection: outboundMailConnection } : undefined);
        }, signal),
      },
      { [MAIL_AUTOMATION_JOB]: (job) => messages.processAutomation(job) },
      { [ATTACHMENT_EXTRACT_JOB]: (job, signal) => attachments.processExtraction(job, signal) },
      {
        ...createMaintenanceHandlers(db, storage),
        [STORAGE_DELETE_JOB]: (job) => attachments.processStorageDelete(job),
        "storage.delete": async (job) => {
          if (typeof job.payload.key !== "string") throw new Error("Invalid storage cleanup job");
          await storage.delete(job.payload.key);
        },
        metrics_reconcile: async () => {
          await metrics.reconcile();
          await messages.reconcileExhaustedSends();
          return { repeatAt: new Date(Date.now() + 60_000) };
        },
      },
      imap,
      pop3,
      {
        [SEARCH_INDEX_JOB]: (job, signal) => search.processIndexJob(job, signal),
        [SEARCH_BACKFILL_JOB]: async () => {
          const enqueued = await search.enqueueIndexBackfill();
          return { repeatAt: new Date(Date.now() + (enqueued ? 1000 : 60_000)) };
        },
      },
      {
        [WEBHOOK_DISPATCH_JOB]: async () => {
          const count = await webhooks.dispatchPending();
          return { repeatAt: new Date(Date.now() + (count ? 250 : 2000)) };
        },
      },
      { [WEBHOOK_DELIVERY_JOB]: (job, signal) => webhooks.deliver(job, signal) },
    ];
    await Promise.all([
      refreshMailboxJobs(),
      ...lanes.map((handlers) => runJobs(db, workerId, handlers, shutdown)),
    ]);
    console.log(JSON.stringify({ event: "worker.stopped" }));
  } finally {
    await client.close();
  }
}

if (import.meta.main) {
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await runWorker({ signal: shutdown.signal });
  } catch {
    console.error(JSON.stringify({ event: "worker.startup_failed" }));
    process.exitCode = 1;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}
