import { hostname } from "node:os";
import {
  ATTACHMENT_EXTRACT_JOB, AuthzService, DomainService, DomainSetupService, MAIL_AUTOMATION_JOB, MAIL_DECIDE_JOB, MAIL_SEND_JOB,
  CLOUDFLARE_WORKER_JOB, enqueueCloudflareWorkers, SEARCH_BACKFILL_JOB, SEARCH_INDEX_JOB, STORAGE_DELETE_JOB, WEBHOOK_DELIVERY_JOB, WebhookDeliveryService,
} from "@openagentinbox/core";
import { workerHeartbeats, type Db } from "@openagentinbox/db";
import { createOutboundProvider, type ProviderOptions } from "@openagentinbox/providers";
import type { S3AttachmentStorage } from "@openagentinbox/storage";
import { eq, sql } from "drizzle-orm";
import { createServices } from "../lib/services.server";
import { createMaintenanceHandlers, DOMAINS_RECHECK_JOB, ensureMetricsJob, ensurePlatformJobs, METRICS_RECONCILE_JOB, WEBHOOK_DISPATCH_JOB } from "./platform-jobs";
import { runJobs, wait, type JobHandler } from "./runner";

const noExternalCredentials = {
  verifySession: async () => null,
  verifyApiKey: async () => null,
  verifyOAuthToken: async () => null,
};

type WorkerOptions = {
  db: Db;
  storage: S3AttachmentStorage;
  encryptionKey: string;
  appUrl: string;
  signal: AbortSignal;
  jobSignal?: AbortSignal;
  outboundFetch?: ProviderOptions["fetch"];
  webhooks?: ConstructorParameters<typeof WebhookDeliveryService>[1];
};

export async function runWorker({
  db, storage, encryptionKey, appUrl, signal, jobSignal = new AbortController().signal, outboundFetch, webhooks: webhookOptions,
}: WorkerOptions) {
  const authz = new AuthzService(db, noExternalCredentials);
  const { config, providers, messages, attachments, metrics, search } = createServices({ db, storage, authz, encryptionKey });
  const domainSetup = new DomainSetupService(db, authz, providers, new DomainService(db, authz), {
    confirmationSecret: encryptionKey, encryptionKey,
    publicOrigin: () => config.publicOrigin(appUrl),
  });
  await config.initialize();
  await enqueueCloudflareWorkers(db);
  if (signal.aborted) return;

  const workerId = crypto.randomUUID();
  const host = hostname();
  const startedAt = new Date();
  const heartbeat = () => db.insert(workerHeartbeats).values({
    workerId, hostname: host, startedAt, lastSeenAt: sql`statement_timestamp()`,
  }).onConflictDoUpdate({
    target: workerHeartbeats.workerId,
    set: { lastSeenAt: sql`statement_timestamp()` },
  });
  await heartbeat();

  try {
    const webhooks = new WebhookDeliveryService(db, { encryptionKey, ...webhookOptions });
    const discover = async () => {
      try {
        await ensureMetricsJob(db);
        await ensurePlatformJobs(db);
      } catch {
        console.error(JSON.stringify({ event: "worker.discovery_failed" }));
      }
    };
    await discover();
    console.log(JSON.stringify({ event: "worker.ready" }));

    const refresh = async (interval: number, action: () => PromiseLike<unknown>, event: string) => {
      while (!signal.aborted) {
        await wait(interval, signal);
        if (signal.aborted) return;
        try {
          await action();
        } catch {
          console.error(JSON.stringify({ event }));
        }
      }
    };
    const lanes: [number, Record<string, JobHandler>][] = [
      [4, {
        [MAIL_SEND_JOB]: (job, signal) => messages.processSend(job, async (connection) => {
          const settings = await providers.getRuntimeConnection(connection.organizationId, connection.id, "send");
          return createOutboundProvider(settings.driver, settings.fields, { fetch: outboundFetch });
        }, signal),
      }],
      [1, { [MAIL_DECIDE_JOB]: (job, signal) => messages.processDecision(job, signal) }],
      [1, { [MAIL_AUTOMATION_JOB]: (job) => messages.processAutomation(job) }],
      [1, {
        [CLOUDFLARE_WORKER_JOB]: (job, signal) => providers.reconcileCloudflareWorker(job, signal, tx => config.publicOrigin(appUrl, tx)),
        [DOMAINS_RECHECK_JOB]: async () => {
          await domainSetup.recheckPending();
          return { repeatAt: new Date(Date.now() + 10 * 60_000) };
        },
      }],
      [2, { [ATTACHMENT_EXTRACT_JOB]: (job, signal) => attachments.processExtraction(job, signal) }],
      [1, {
        ...createMaintenanceHandlers(db, storage),
        [STORAGE_DELETE_JOB]: (job) => attachments.processStorageDelete(job),
        "storage.delete": async (job) => {
          if (typeof job.payload.key !== "string") throw new Error("Invalid storage cleanup job");
          await storage.delete(job.payload.key);
        },
        [METRICS_RECONCILE_JOB]: async () => {
          await metrics.reconcile();
          await messages.reconcileExhaustedSends();
          return { repeatAt: new Date(Date.now() + 60_000) };
        },
      }],
      [2, { [SEARCH_INDEX_JOB]: (job, signal) => search.processIndexJob(job, signal) }],
      [1, {
        [SEARCH_BACKFILL_JOB]: async () => {
          const enqueued = await search.enqueueIndexBackfill();
          return { repeatAt: new Date(Date.now() + (enqueued ? 1000 : 60_000)) };
        },
      }],
      [1, {
        [WEBHOOK_DISPATCH_JOB]: async () => {
          const count = await webhooks.dispatchPending();
          return { repeatAt: new Date(Date.now() + (count ? 250 : 2000)) };
        },
      }],
      [8, { [WEBHOOK_DELIVERY_JOB]: (job, signal) => webhooks.deliver(job, signal) }],
    ];
    await Promise.all([
      refresh(10_000, discover, "worker.discovery_failed"),
      refresh(30_000, heartbeat, "worker.heartbeat_failed"),
      ...lanes.flatMap(([concurrency, handlers]) =>
        Array.from({ length: concurrency }, () => runJobs(db, workerId, handlers, signal, jobSignal))),
    ]);
  } finally {
    await db.delete(workerHeartbeats).where(eq(workerHeartbeats.workerId, workerId));
  }
  console.log(JSON.stringify({ event: "worker.stopped" }));
}
