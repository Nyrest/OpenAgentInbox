import { loadServerEnv } from "../../shared/src/env";
import { createDbClient } from "./client";
import { runMigrations } from "./migrations";

const client = createDbClient({ databaseUrl: loadServerEnv().DATABASE_URL });
try {
  await runMigrations(client.db);
  console.log("Database migrations applied.");
} catch {
  console.error("Database migration failed. Check connectivity and migration history.");
  process.exitCode = 1;
} finally {
  await client.close();
}
