import { Pool } from "pg";
import { createApp } from "./app.js";
import { resolveDbConfig, type DbConfig } from "./db-config.js";
import { InMemoryStore, PgStore, type Store } from "./store.js";
import { createSampleSink } from "./samples.js";
import { poolConfigFromEnv } from "./perf.js";

const port = Number(process.env.API_PORT ?? 3001);

// OTA-005: validate data-store config before creating any store or
// listening. Production without DATABASE_URL (or a foreign scheme,
// or DB_SYNCHRONIZE on) exits non-zero with a clean message instead
// of silently serving from process memory. The message names the
// variable only — never the connection string.
let dbConfig: DbConfig;
try {
  dbConfig = resolveDbConfig();
} catch (e) {
  console.error("[api] invalid data-store configuration:", e instanceof Error ? e.message : String(e));
  process.exit(1);
}

let store: Store;
if (dbConfig.databaseUrl) {
  // OTA-067: explicit pool sizing/timeouts (DB_POOL_* env, fail-safe
  // defaults in perf.ts) instead of implicit pg defaults.
  store = new PgStore(new Pool({
    connectionString: dbConfig.databaseUrl,
    ...poolConfigFromEnv(),
  }));
  console.log("[api] PostgreSQL store (source of truth)");
} else {
  // Local dev without Docker only; compose always sets DATABASE_URL
  // and production without it was refused above.
  store = new InMemoryStore();
  console.warn("[api] DATABASE_URL not set — in-memory store, data lost on restart");
}

// OTA-020: provider-response samples. MONGO_URL set -> MongoDB sink,
// unset -> bounded in-memory sink; either way booking keeps working
// when MongoDB is down. Pass the validated URL so a blank MONGO_URL
// cannot create a sink with a whitespace connection string.
const sampleSink = createSampleSink({ MONGO_URL: dbConfig.mongoUrl ?? undefined });
console.log(`[api] provider samples -> ${sampleSink.metrics().backend} sink`);

createApp(store, sampleSink).listen(port, () => {
  console.log(`[api] listening on http://localhost:${port}`);
});
