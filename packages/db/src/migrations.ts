import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import type { Db } from "./client";

function resolveMigrationsFolder(): string {
  try {
    return fileURLToPath(new URL("./migrations/", import.meta.resolve("@openagentinbox/db/package.json")));
  } catch {
    const require = createRequire(import.meta.url);
    return join(dirname(require.resolve("@openagentinbox/db/package.json")), "migrations");
  }
}

export async function runMigrations(db: Db): Promise<void> {
  const migrationsFolder = resolveMigrationsFolder();
  const migrations = readMigrationFiles({ migrationsFolder }).map((migration) => ({
    ...migration,
    // Preserve migration identity across Windows and Unix checkouts.
    hash: createHash("sha256").update(migration.sql.join("--> statement-breakpoint").replace(/\r\n/g, "\n")).digest("hex"),
  }));

  await db.transaction(async (tx) => {
    // Web and worker may start on an empty database at the same time.
    await tx.execute(sql`select pg_advisory_xact_lock(481283506, 1)`);
    await tx.execute(sql`create schema if not exists drizzle`);
    await tx.execute(sql`
      create table if not exists drizzle.__drizzle_migrations (
        created_at bigint primary key,
        hash text not null
      )
    `);
    const { rows } = await tx.execute<{ created_at: number | string | bigint; hash: string }>(
      sql`select created_at, hash from drizzle.__drizzle_migrations`,
    );
    const applied = new Map(rows.map(({ created_at, hash }) => [Number(created_at), hash]));
    const expected = new Map(migrations.map((migration) => [migration.folderMillis, migration.hash]));
    for (const [timestamp, hash] of applied) {
      if (expected.get(timestamp) !== hash) {
        throw new Error(`Migration ${timestamp} differs from the applied database migration`);
      }
    }

    for (const migration of migrations) {
      if (applied.has(migration.folderMillis)) continue;
      for (const statement of migration.sql) {
        if (statement.trim()) await tx.execute(sql.raw(statement));
      }
      await tx.execute(sql`
        insert into drizzle.__drizzle_migrations (created_at, hash)
        values (${migration.folderMillis}, ${migration.hash})
      `);
    }
  });
}
