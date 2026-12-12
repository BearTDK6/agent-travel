import { Pool } from "pg";
import { createApp } from "./app.js";
import { InMemoryStore, PgStore, type Store } from "./store.js";
import { createSampleSink } from "./samples.js";
import { poolConfigFromEnv } from "./perf.js";

const port = Number(process.env.API_PORT ?? 3001);

let store: Store;
if (process.env.DATABASE_URL) {
  // OTA-067: explicit pool sizing/timeouts (DB_POOL_* env, fail-safe
  // defaults in perf.ts) instead of implicit pg defaults.
  store = new PgStore(new Pool({
    connectionString: process.env.DATABASE_URL,
    ...poolConfigFromEnv(),
  }));
  console.log("[api] PostgreSQL store (source of truth)");
} else {
  // Local dev without Docker only; compose always sets DATABASE_URL.
  store = new InMemoryStore();
  console.warn("[api] DATABASE_URL not set — in-memory store, data lost on restart");
}

// OTA-020: provider-response samples. MONGO_URL set -> MongoDB sink,
// unset -> bounded in-memory sink; either way booking keeps working
// when MongoDB is down.
const sampleSink = createSampleSink();
console.log(`[api] provider samples -> ${sampleSink.metrics().backend} sink`);

createApp(store, sampleSink).listen(port, () => {
  console.log(`[api] listening on http://localhost:${port}`);
});
