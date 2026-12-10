import { Pool } from "pg";
import { createApp } from "./app.js";
import { InMemoryStore, PgStore, type Store } from "./store.js";

const port = Number(process.env.API_PORT ?? 3001);

let store: Store;
if (process.env.DATABASE_URL) {
  store = new PgStore(new Pool({ connectionString: process.env.DATABASE_URL }));
  console.log("[api] PostgreSQL store (source of truth)");
} else {
  // Local dev without Docker only; compose always sets DATABASE_URL.
  store = new InMemoryStore();
  console.warn("[api] DATABASE_URL not set — in-memory store, data lost on restart");
}

createApp(store).listen(port, () => {
  console.log(`[api] listening on http://localhost:${port}`);
});
