import { setTimeout as delay } from "node:timers/promises";
import { sql } from "drizzle-orm";
import { bootstrapInitialAdmin, createDbClient, runMigrations } from "@openagentinbox/db";
import { createAttachmentStorage } from "@openagentinbox/storage";
import { createAuth } from "@openagentinbox/web/auth";

async function run() {
  const client = createDbClient();
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  try {
    const { db } = client;
    await runMigrations(db);
    await bootstrapInitialAdmin(db, createAuth(db));
    await createAttachmentStorage().checkReady();
    console.log(JSON.stringify({ event: "worker.ready" }));

    while (!shutdown.signal.aborted) {
      try {
        // Future job handlers register their job types here before the worker starts claiming work.
        await db.execute(sql`select 1`);
        await delay(5000, undefined, { signal: shutdown.signal });
      } catch {
        if (shutdown.signal.aborted) break;
        console.error(JSON.stringify({ event: "worker.poll_failed" }));
        await delay(5000, undefined, { signal: shutdown.signal }).catch((error: unknown) => {
          if (!shutdown.signal.aborted) throw error;
        });
      }
    }
    console.log(JSON.stringify({ event: "worker.stopped" }));
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    await client.close();
  }
}

await run().catch(() => {
  console.error(JSON.stringify({ event: "worker.startup_failed" }));
  process.exitCode = 1;
});
