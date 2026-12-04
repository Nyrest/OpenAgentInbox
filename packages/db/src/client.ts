import { createRequire } from "node:module";
import type { PGlite } from "@electric-sql/pglite";
import { drizzle as createPgDrizzle, type NodePgQueryResultHKT } from "drizzle-orm/node-postgres";
import type { PgDatabase } from "drizzle-orm/pg-core";
import type { PgliteQueryResultHKT } from "drizzle-orm/pglite";
import { Pool } from "pg";
import * as schema from "./schema";

export type Db = PgDatabase<NodePgQueryResultHKT | PgliteQueryResultHKT, typeof schema>;

export type DbClient = {
  db: Db;
  close(): Promise<void>;
};

export function createDbClient(options: { databaseUrl?: string; pglite?: PGlite; maxConnections?: number } = {}): DbClient {
  if (options.pglite) {
    if (options.databaseUrl) throw new Error("Choose a PostgreSQL URL or a PGlite instance");
    const client = options.pglite;
    const { drizzle: createPgliteDrizzle } = createRequire(import.meta.url)("drizzle-orm/pglite") as typeof import("drizzle-orm/pglite");
    return { db: createPgliteDrizzle(client, { schema }), close: () => client.close() };
  }

  const connectionString = options.databaseUrl ?? process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is required");
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 5_000, max: options.maxConnections });
  // node-postgres emits errors for idle clients after a network interruption.
  // Connections are evicted by the pool, and subsequent health checks detect outages.
  pool.on("error", () => console.error(JSON.stringify({ event: "database_idle_connection_error" })));
  return { db: createPgDrizzle(pool, { schema }), close: () => pool.end() };
}
