/**
 * OTA-005 (#6): data-store configuration, resolved once at startup.
 *
 * PostgreSQL is the source of truth (docs/data-stores.md); MongoDB
 * only holds filtered provider samples and may be absent; the
 * in-memory store is a local-dev/test mirror that loses everything
 * on restart. Before this guard, NODE_ENV=production without
 * DATABASE_URL silently served from process memory and migrate
 * skipped with exit 0 — a misconfigured deploy looked healthy while
 * orders evaporated. Now, like SESSION_SECRET / PII_ENCRYPTION_KEY,
 * production fails fast instead:
 * - production + missing/blank DATABASE_URL -> refuse to start;
 * - a set DATABASE_URL / MONGO_URL with a foreign scheme -> refuse
 *   (a typo must not fall back silently or reach the driver);
 * - DB_SYNCHRONIZE can never enable schema sync: there is no ORM
 *   synchronize in this codebase, schema changes ship only as the
 *   explicit, idempotent migration in schema.ts. true/1/yes is
 *   refused, unknown values are refused too (never silently
 *   misread); only false/0/empty/unset is accepted.
 * Dev (anything but production) without DATABASE_URL keeps the
 * in-memory local mode, and without MONGO_URL the bounded in-memory
 * sample sink. Error messages name the variable only — they never
 * echo the connection string or its password.
 */

export interface DbConfig {
  isProduction: boolean;
  /** Trimmed postgres:// URL, or null in dev in-memory mode. */
  databaseUrl: string | null;
  /** Trimmed mongodb:// URL, or null (in-memory sample sink). */
  mongoUrl: string | null;
  /** Always false: schema changes are explicit migrations only. */
  synchronize: false;
}

const POSTGRES_URL = /^postgres(?:ql)?:\/\/\S+$/i;
const MONGO_URL = /^mongodb(?:\+srv)?:\/\/\S+$/i;

function trimmed(value: string | undefined): string | null {
  const v = value?.trim();
  return v ? v : null;
}

function assertSynchronizeOff(env: NodeJS.ProcessEnv): void {
  const raw = trimmed(env.DB_SYNCHRONIZE)?.toLowerCase() ?? null;
  if (raw === null || raw === "false" || raw === "0") return;
  if (raw === "true" || raw === "1" || raw === "yes") {
    throw new Error(
      "DB_SYNCHRONIZE=true is refused: schema synchronize is disabled, " +
        "schema changes ship only as the explicit migration (schema.ts / " +
        "node dist/migrate.js). Unset DB_SYNCHRONIZE or set it to false.",
    );
  }
  throw new Error(
    "DB_SYNCHRONIZE has an unrecognised value: only false, 0 or unset " +
      "is accepted (schema synchronize is disabled; explicit migration only).",
  );
}

/**
 * Resolve + validate the data-store env. Pure: reads only `env`,
 * opens no connection. `validateMongo: false` is for migrate.ts,
 * which never connects to MongoDB and must not fail on its config.
 */
export function resolveDbConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: { validateMongo?: boolean } = {},
): DbConfig {
  const isProduction = env.NODE_ENV?.trim() === "production";
  assertSynchronizeOff(env);

  const databaseUrl = trimmed(env.DATABASE_URL);
  if (databaseUrl === null) {
    if (isProduction) {
      throw new Error(
        "DATABASE_URL is required when NODE_ENV=production " +
          "(refusing to serve orders from the in-memory store, " +
          "which loses all data on restart)",
      );
    }
  } else if (!POSTGRES_URL.test(databaseUrl)) {
    throw new Error(
      "DATABASE_URL must be a postgres:// or postgresql:// connection " +
        "string (value not shown); refusing to start with a foreign scheme",
    );
  }

  let mongoUrl: string | null = null;
  if (options.validateMongo !== false) {
    mongoUrl = trimmed(env.MONGO_URL);
    if (mongoUrl !== null && !MONGO_URL.test(mongoUrl)) {
      throw new Error(
        "MONGO_URL must be a mongodb:// or mongodb+srv:// connection " +
          "string (value not shown), or unset for the in-memory sample sink",
      );
    }
  }

  return { isProduction, databaseUrl, mongoUrl, synchronize: false };
}
