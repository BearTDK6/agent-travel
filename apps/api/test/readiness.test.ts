/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
import { afterAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { readFileSync } from "node:fs";
import { createApp } from "../src/app.js";
import { InMemoryStore, PgStore, type Store } from "../src/store.js";

/** #133: /health is liveness, /ready is readiness (store ping). */
const servers: Server[] = [];
async function serve(store: Store): Promise<string> {
  const server = createApp(store).listen(0);
  servers.push(server);
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("no address");
  return `http://127.0.0.1:${address.port}`;
}
afterAll(() => servers.forEach((s) => s.close()));

function storeWithPing(ping: () => Promise<void>): Store {
  const store = new InMemoryStore();
  store.ping = ping;
  return store;
}

describe("#133 readiness", () => {
  it("GET /ready is 200 when the store answers, no-store", async () => {
    const base = await serve(new InMemoryStore());
    const res = await fetch(`${base}/ready`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ status: "ready", database: "ok" });
  });

  it("GET /ready is 503 without leaking internals when the store is down; /health stays 200", async () => {
    const base = await serve(
      storeWithPing(async () => {
        throw new Error("connect ECONNREFUSED postgres://secret-host:5432/ota");
      }),
    );
    const ready = await fetch(`${base}/ready`);
    expect(ready.status).toBe(503);
    expect(ready.headers.get("cache-control")).toBe("no-store");
    const body = await ready.text();
    expect(JSON.parse(body)).toEqual({ status: "not_ready", database: "unavailable" });
    expect(body).not.toContain("secret-host");
    expect(body).not.toContain("ECONNREFUSED");

    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
    expect((await health.json()).status).toBe("ok");
  });

  it("PgStore.ping runs SELECT 1 and propagates failure", async () => {
    const calls: any[] = [];
    const ok = new PgStore({
      query: async (cfg: any) => {
        calls.push(cfg);
        return { rows: [{ "?column?": 1 }] };
      },
    } as any);
    await ok.ping();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toBe("SELECT 1");

    const down = new PgStore({
      query: async () => {
        throw new Error("db down");
      },
    } as any);
    await expect(down.ping()).rejects.toThrow("db down");

    const hung = new PgStore({ query: () => new Promise(() => undefined) } as any);
    const started = Date.now();
    await expect(hung.ping()).rejects.toThrow("timed out");
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it("#134: concurrent/repeated pings on a hung pool queue at most one query", async () => {
    let queries = 0;
    let release: (() => void) | undefined;
    const hung = new PgStore({
      query: () => {
        queries++;
        return new Promise((resolve) => {
          release = () => resolve({ rows: [{ "?column?": 1 }] });
        });
      },
    } as any, 50);
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () => hung.ping()),
    );
    expect(results.every((r) => r.status === "rejected")).toBe(true);
    expect(queries).toBe(1);
    // Next healthchecks while still hung reuse the same queued query.
    await expect(hung.ping()).rejects.toThrow("timed out");
    expect(queries).toBe(1);
    // Once the queued query settles, a fresh ping queries again.
    release?.();
    await new Promise((r) => setTimeout(r, 10));
    const ok = hung.ping();
    expect(queries).toBe(2);
    release?.();
    await ok;
  });

  it("compose: api healthcheck uses /ready and no Redis service/env/depends_on remains", () => {
    const compose = readFileSync(new URL("../../../docker-compose.yml", import.meta.url), "utf8");
    expect(compose).toContain("127.0.0.1:3001/ready");
    expect(compose).not.toContain("REDIS_URL");
    expect(compose).not.toMatch(/^\s+redis:/m);
    expect(compose).not.toContain("redis-data");
  });
});
