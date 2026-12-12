/**
 * OTA-005 (#6): data-store configuration guardrails.
 *
 * Before this task the API silently fell back to the in-memory store
 * when NODE_ENV=production had no DATABASE_URL, and migrate skipped
 * with exit 0 — a production deploy could serve (and lose) orders
 * from process memory. resolveDbConfig now fails fast instead:
 * production requires a postgres:// DATABASE_URL, a set-but-wrong
 * scheme for DATABASE_URL/MONGO_URL is refused, and DB_SYNCHRONIZE
 * can never turn schema sync on (explicit migrations only). Error
 * messages must never echo the connection string or its password.
 * All URLs below are fake (.invalid hosts / clearly fake passwords).
 */
import { describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { resolveDbConfig } from "../src/db-config.js";
import { MIGRATION_SQL, runMigrations } from "../src/schema.js";
import { AIRLINE_CATALOG, AIRPORT_CATALOG } from "../src/catalog.js";

const FAKE_PG = "postgres://ota_fake:fake-pass-005@db.invalid:5432/ota_fake";
const FAKE_PG_LONG = "postgresql://ota_fake:fake-pass-005@db.invalid:5432/ota_fake";
const FAKE_MONGO = "mongodb://mongo.invalid:27017/ota_fake";
const FAKE_MONGO_SRV = "mongodb+srv://mongo.invalid/ota_fake";

function thrownMessage(env: NodeJS.ProcessEnv): string {
  try {
    resolveDbConfig(env);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  throw new Error("expected resolveDbConfig to throw");
}

describe("OTA-005 resolveDbConfig: DATABASE_URL", () => {
  it("production without DATABASE_URL refuses (unset, empty, whitespace)", () => {
    for (const databaseUrl of [undefined, "", "   ", "\t\n"]) {
      const message = thrownMessage({ NODE_ENV: "production", DATABASE_URL: databaseUrl });
      expect(message).toContain("DATABASE_URL");
      expect(message).toContain("production");
    }
  });

  it("dev without DATABASE_URL stays in-memory local mode (null)", () => {
    for (const nodeEnv of [undefined, "development", "test"]) {
      const config = resolveDbConfig({ NODE_ENV: nodeEnv });
      expect(config.isProduction).toBe(false);
      expect(config.databaseUrl).toBeNull();
      expect(config.mongoUrl).toBeNull();
    }
    expect(resolveDbConfig({ DATABASE_URL: "  " }).databaseUrl).toBeNull();
  });

  it("production with a valid postgres/postgresql URL resolves trimmed", () => {
    for (const url of [FAKE_PG, FAKE_PG_LONG, `  ${FAKE_PG}  `]) {
      const config = resolveDbConfig({ NODE_ENV: "production", DATABASE_URL: url });
      expect(config.isProduction).toBe(true);
      expect(config.databaseUrl).toBe(url.trim());
    }
  });

  it("wrong DATABASE_URL scheme throws without echoing the string or password", () => {
    for (const url of [
      "mysql://ota_fake:fake-pass-005@db.invalid:3306/ota_fake",
      "http://db.invalid/ota_fake",
      "postgres:ota_fake",
      "not-a-url-with-fake-pass-005",
    ]) {
      const message = thrownMessage({ NODE_ENV: "production", DATABASE_URL: url });
      expect(message).toContain("DATABASE_URL");
      expect(message).not.toContain("fake-pass-005");
      expect(message).not.toContain("db.invalid");
      expect(message).not.toContain(url);
    }
    // Wrong scheme is refused in dev too — a typo must not silently
    // fall back to in-memory or reach pg with a foreign scheme.
    expect(() => resolveDbConfig({ DATABASE_URL: "mysql://db.invalid/x" })).toThrow(/DATABASE_URL/);
  });
});

describe("OTA-005 resolveDbConfig: DB_SYNCHRONIZE stays off", () => {
  it("true/1/yes (any case, padded) is refused: migrations only", () => {
    for (const value of ["true", "TRUE", "True", "1", "yes", "YES", " true "]) {
      const message = thrownMessage({ DATABASE_URL: FAKE_PG, DB_SYNCHRONIZE: value });
      expect(message).toContain("DB_SYNCHRONIZE");
      expect(message.toLowerCase()).toContain("migration");
    }
  });

  it("false/0/empty/unset is accepted and synchronize is always false", () => {
    for (const value of [undefined, "", "  ", "false", "FALSE", "0"]) {
      const config = resolveDbConfig({ DATABASE_URL: FAKE_PG, DB_SYNCHRONIZE: value });
      expect(config.synchronize).toBe(false);
    }
  });

  it("unknown values throw instead of being silently misread", () => {
    for (const value of ["no", "off", "on", "2", "maybe"]) {
      expect(() => resolveDbConfig({ DATABASE_URL: FAKE_PG, DB_SYNCHRONIZE: value }))
        .toThrow(/DB_SYNCHRONIZE/);
    }
  });
});

describe("OTA-005 resolveDbConfig: MONGO_URL", () => {
  it("absent/empty MONGO_URL is fine (in-memory sample sink)", () => {
    expect(resolveDbConfig({ DATABASE_URL: FAKE_PG }).mongoUrl).toBeNull();
    expect(resolveDbConfig({ DATABASE_URL: FAKE_PG, MONGO_URL: "  " }).mongoUrl).toBeNull();
    // Even in production: MongoDB is samples-only, never source of truth.
    const prod = resolveDbConfig({ NODE_ENV: "production", DATABASE_URL: FAKE_PG });
    expect(prod.mongoUrl).toBeNull();
  });

  it("mongodb:// and mongodb+srv:// resolve trimmed", () => {
    expect(resolveDbConfig({ MONGO_URL: FAKE_MONGO }).mongoUrl).toBe(FAKE_MONGO);
    expect(resolveDbConfig({ MONGO_URL: ` ${FAKE_MONGO_SRV} ` }).mongoUrl).toBe(FAKE_MONGO_SRV);
  });

  it("wrong MONGO_URL scheme throws without echoing the string or password", () => {
    const url = "postgres://ota_fake:fake-pass-005@mongo.invalid:5432/ota_fake";
    const message = thrownMessage({ DATABASE_URL: FAKE_PG, MONGO_URL: url });
    expect(message).toContain("MONGO_URL");
    expect(message).not.toContain("fake-pass-005");
    expect(message).not.toContain("mongo.invalid");
    expect(message).not.toContain(url);
  });

  it("migrate path can skip MongoDB validation (it never connects to it)", () => {
    const config = resolveDbConfig(
      { NODE_ENV: "production", DATABASE_URL: FAKE_PG, MONGO_URL: "http://mongo.invalid" },
      { validateMongo: false },
    );
    expect(config.databaseUrl).toBe(FAKE_PG);
    expect(config.mongoUrl).toBeNull();
  });
});

describe("OTA-005 migration SQL is idempotent (static check)", () => {
  it("every CREATE TABLE / CREATE INDEX carries IF NOT EXISTS", () => {
    const creates = MIGRATION_SQL.match(/CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX)\b[^;]*/gi) ?? [];
    expect(creates.length).toBeGreaterThan(20);
    for (const stmt of creates) {
      expect(stmt, stmt.slice(0, 80)).toMatch(/IF\s+NOT\s+EXISTS/i);
    }
  });

  it("every ADD COLUMN carries IF NOT EXISTS; no DROP/TRUNCATE", () => {
    const adds = MIGRATION_SQL.match(/ADD\s+COLUMN\b[^;]*/gi) ?? [];
    expect(adds.length).toBeGreaterThan(5);
    for (const stmt of adds) {
      expect(stmt, stmt.slice(0, 80)).toMatch(/ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS/i);
    }
    expect(MIGRATION_SQL).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX)\b/i);
    expect(MIGRATION_SQL).not.toMatch(/\bTRUNCATE\b/i);
  });

  it("runMigrations seeds SystemConfig once (DO NOTHING) and upserts catalog", async () => {
    const queries: { sql: string; params?: unknown[] }[] = [];
    const fakePool = {
      query: async (sql: string, params?: unknown[]) => {
        queries.push({ sql, params });
        return { rows: [] };
      },
    } as unknown as Pool;

    await runMigrations(fakePool);
    await runMigrations(fakePool); // second run: same shape, no error

    const perRun = 2 + AIRPORT_CATALOG.length + AIRLINE_CATALOG.length;
    expect(queries).toHaveLength(perRun * 2);
    for (const run of [queries.slice(0, perRun), queries.slice(perRun)]) {
      expect(run[0]?.sql).toBe(MIGRATION_SQL);
      // SystemConfig seed never overwrites PO edits.
      expect(run[1]?.sql).toContain('INSERT INTO "SystemConfig"');
      expect(run[1]?.sql).toContain("ON CONFLICT (id) DO NOTHING");
      const seeded = JSON.parse(String(run[1]?.params?.[0])) as { brandName?: string };
      expect(seeded.brandName).toBe("Muse Travel");
      // Catalog mirror is an upsert per code, never a delete.
      for (const q of run.slice(2)) {
        expect(q.sql).toMatch(/INSERT INTO (airports|airlines)/);
        expect(q.sql).toContain("ON CONFLICT (code) DO UPDATE");
        expect(q.sql).not.toMatch(/\bDELETE\b/i);
      }
    }
  });
});
