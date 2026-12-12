/**
 * Migrate/seed hook, run automatically before the API starts in Docker
 * Compose (`node dist/migrate.js && node dist/index.js`). Idempotent SQL
 * DDL + SystemConfig seed (Muse defaults, never overwrites PO edits).
 * Tech debt (demo): plain SQL via `pg` instead of TypeORM migrations.
 */
import { Pool } from "pg";
import { runMigrations } from "./schema.js";
import { redactText } from "./observability.js";

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.warn("[api] migrate: DATABASE_URL not set, skipping (in-memory local mode)");
    return;
  }
  const pool = new Pool({ connectionString: url });
  try {
    // Postgres healthcheck gates compose startup, but retry briefly anyway
    // so a cold company server does not crash-loop the api container.
    let lastError: unknown;
    for (let attempt = 1; attempt <= 15; attempt++) {
      try {
        await runMigrations(pool);
        console.log("[api] migrate/seed done (SystemConfig seeded if empty)");
        return;
      } catch (e) {
        lastError = e;
        console.warn(`[api] migrate attempt ${attempt} failed, retrying in 2s`);
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
    throw lastError;
  } finally {
    await pool.end();
  }
}

main().catch((e: unknown) => {
  console.error("[api] migrate failed", redactText(e instanceof Error ? e.message : String(e)));
  process.exit(1);
});
