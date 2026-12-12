/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import { InMemoryStore } from "../src/store.js";
import {
  normalizeRoute,
  observabilityConfigFromEnv,
  redactForLog,
  redactText,
  RequestStats,
  REDACTED,
} from "../src/observability.js";

describe("redactForLog (OTA-027)", () => {
  it("redacts nested contact/passenger/token fields, keeps safe fields", () => {
    const input = {
      origin: "HAN",
      totalPriceVnd: 1040000,
      contact: { name: "Nguyen Van A", email: "a@example.com", phone: "0901234567" },
      passengers: [{ firstName: "Van A", lastName: "Nguyen", dateOfBirth: "1990-01-01" }],
      csrfToken: "secret-token",
      apiKey: "ad-key-123",
      holdCode: "MUSE3MV3MD",
      nested: { sessionId: "sess-1", ok: true },
    };
    const out = redactForLog(input) as any;
    expect(out.origin).toBe("HAN");
    expect(out.totalPriceVnd).toBe(1040000);
    expect(out.contact).toBe(REDACTED);
    expect(out.passengers).toBe(REDACTED);
    expect(out.csrfToken).toBe(REDACTED);
    expect(out.apiKey).toBe(REDACTED);
    expect(out.holdCode).toBe(REDACTED);
    expect(out.nested.sessionId).toBe(REDACTED);
    expect(out.nested.ok).toBe(true);
    // Input is not mutated.
    expect((input.contact as any).email).toBe("a@example.com");
  });

  it("redacts inside arrays and matches keys case-insensitively", () => {
    const out = redactForLog([{ Email: "x@y.zz" }, { OTP: "123456" }, { code: "OK" }]) as any;
    expect(out[0].Email).toBe(REDACTED);
    expect(out[1].OTP).toBe(REDACTED);
    expect(out[2].code).toBe("OK");
  });

  it("redactText masks emails and long digit runs in free text", () => {
    expect(redactText("failed for a@example.com, call 0901234567")).toBe(
      `failed for ${REDACTED}, call ${REDACTED}`,
    );
    expect(redactText("plain message, no PII")).toBe("plain message, no PII");
  });
});

describe("normalizeRoute (OTA-027)", () => {
  it("collapses UUIDs and long ids, keeps plain paths", () => {
    expect(normalizeRoute("GET", "/api/v1/orders/550e8400-e29b-41d4-a716-446655440000"))
      .toBe("GET /api/v1/orders/:id");
    expect(normalizeRoute("GET", "/api/v1/flight-searches/abc123")).toBe("GET /api/v1/flight-searches/abc123");
    expect(normalizeRoute("POST", "/api/v1/flight-searches")).toBe("POST /api/v1/flight-searches");
  });
});

describe("RequestStats (OTA-027)", () => {
  it("computes p50/p95/p99 from recorded durations", () => {
    const stats = new RequestStats();
    for (let ms = 1; ms <= 100; ms++) stats.record("POST /api/v1/flight-searches", ms, 200);
    const route = stats.snapshot().routes[0];
    expect(route.count).toBe(100);
    expect(route.p50Ms).toBe(50);
    expect(route.p95Ms).toBe(95);
    expect(route.p99Ms).toBe(99);
    expect(route.errors).toBe(0);
  });

  it("counts errors and provider errors separately", () => {
    const stats = new RequestStats();
    stats.record("POST /api/v1/flight-quotes", 40, 201);
    stats.record("POST /api/v1/flight-quotes", 30, 409);
    stats.recordProviderError("SOLD_OUT");
    stats.recordProviderError("SOLD_OUT");
    stats.recordProviderError("PRICE_CHANGED");
    const snap = stats.snapshot();
    expect(snap.routes[0].errors).toBe(1);
    expect(snap.providerErrors).toEqual({ SOLD_OUT: 2, PRICE_CHANGED: 1 });
  });

  it("raises SLOW_P95 and HIGH_ERROR_RATE alerts only with enough samples", () => {
    const stats = new RequestStats({ searchQuotaPerMin: 120, slowMs: 100, errorRate: 0.05, minSamples: 5 });
    for (let i = 0; i < 5; i++) stats.record("GET /api/v1/orders/:id", 200, 200);
    const types = stats.snapshot().alerts.map((a) => a.type);
    expect(types).toContain("SLOW_P95");
    expect(types).not.toContain("HIGH_ERROR_RATE");
    stats.record("GET /api/v1/orders/:id", 200, 500);
    const types2 = stats.snapshot().alerts.map((a) => a.type);
    expect(types2).toContain("HIGH_ERROR_RATE");
  });

  it("quota window prunes searches older than a minute and alerts at the limit", () => {
    const stats = new RequestStats({ searchQuotaPerMin: 2, slowMs: 1000, errorRate: 0.05, minSamples: 5 });
    const t = Date.now();
    stats.recordSearch(t);
    stats.recordSearch(t + 1000);
    expect(stats.searchesLastMinute(t + 2000)).toBe(2);
    expect(stats.snapshot().alerts.map((a) => a.type)).toContain("SEARCH_QUOTA_EXCEEDED");
    expect(stats.searchesLastMinute(t + 61_000)).toBe(1);
    expect(stats.snapshot().alerts.map((a) => a.type)).not.toContain("SEARCH_QUOTA_EXCEEDED");
  });

  it("observabilityConfigFromEnv falls back on invalid values", () => {
    const cfg = observabilityConfigFromEnv({
      SEARCH_QUOTA_PER_MIN: "abc",
      OBSERVABILITY_SLOW_MS: "-5",
      OBSERVABILITY_ERROR_RATE: "2",
    } as NodeJS.ProcessEnv);
    expect(cfg.searchQuotaPerMin).toBe(120);
    expect(cfg.slowMs).toBe(1000);
    expect(cfg.errorRate).toBe(0.05);
    const ok = observabilityConfigFromEnv({
      SEARCH_QUOTA_PER_MIN: "10",
      OBSERVABILITY_SLOW_MS: "250",
      OBSERVABILITY_ERROR_RATE: "0.1",
    } as NodeJS.ProcessEnv);
    expect(ok.searchQuotaPerMin).toBe(10);
    expect(ok.slowMs).toBe(250);
    expect(ok.errorRate).toBe(0.1);
  });
});

describe("traceId + observability endpoint (OTA-027)", () => {
  let server: Server;
  let base: string;

  beforeAll(async () => {
    server = createApp(new InMemoryStore()).listen(0);
    const address = server.address();
    if (typeof address !== "object" || address === null) throw new Error("no address");
    base = `http://127.0.0.1:${address.port}`;
  });
  afterAll(() => server.close());

  const futureDate = () => new Date(Date.now() + 14 * 24 * 3600_000).toISOString().slice(0, 10);

  async function newClient() {
    const res = await fetch(`${base}/api/v1/session`);
    const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
    const session = await res.json();
    const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const r = await fetch(`${base}${path}`, {
        method,
        headers: {
          "content-type": "application/json", cookie,
          ...(method === "POST" ? { "x-csrf-token": session.csrfToken } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: r.status, body: await r.json().catch(() => null), headers: r.headers };
    };
    return { call };
  }

  it("every response carries x-trace-id; client-supplied id is echoed", async () => {
    const res = await fetch(`${base}/health`);
    const generated = res.headers.get("x-trace-id") ?? "";
    expect(generated).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

    const echoed = await fetch(`${base}/no-such-path`, { headers: { "x-trace-id": "support-trace-42" } });
    expect(echoed.headers.get("x-trace-id")).toBe("support-trace-42");
    const body = await echoed.json();
    expect(echoed.status).toBe(404);
    // The error body carries the SAME traceId as the header and the log.
    expect(body.traceId).toBe("support-trace-42");
  });

  it("observability endpoint shows search latency, quota and provider errors", async () => {
    const client = await newClient();
    const created = await client.call("POST", "/api/v1/flight-searches", {
      origin: "HAN", destination: "SGN", departureDate: futureDate(),
      passengers: { adults: 1, children: 0, infants: 0 }, scenario: "sold-out",
    });
    expect(created.status).toBe(202);
    const search = await client.call("GET", `/api/v1/flight-searches/${created.body.searchId}`);
    const offer = search.body.offers[0];
    const pkg = offer.farePackages[0];
    const quote = await client.call("POST", "/api/v1/flight-quotes", {
      searchId: created.body.searchId, offerId: offer.offerId, packageId: pkg.packageId,
    });
    expect(quote.status).toBe(409);
    expect(quote.body.code).toBe("SOLD_OUT");

    const obs = await fetch(`${base}/api/v1/observability`);
    expect(obs.status).toBe(200);
    const snap = await obs.json();
    expect(snap.quota.searchesLastMinute).toBeGreaterThanOrEqual(1);
    expect(snap.quota.limit).toBe(120);
    expect(snap.providerErrors.SOLD_OUT).toBeGreaterThanOrEqual(1);
    const searchRoute = snap.routes.find((r: any) => r.route === "POST /api/v1/flight-searches");
    expect(searchRoute).toBeTruthy();
    expect(searchRoute.count).toBeGreaterThanOrEqual(1);
    expect(searchRoute.p95Ms).toBeGreaterThanOrEqual(0);
    expect(Array.isArray(snap.alerts)).toBe(true);
    // No customer data in the snapshot.
    expect(JSON.stringify(snap)).not.toContain("a@example.com");
  });

  it("access log lines never contain passenger data (full order flow)", async () => {
    const lines: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
    try {
      const client = await newClient();
      const created = await client.call("POST", "/api/v1/flight-searches", {
        origin: "HAN", destination: "SGN", departureDate: futureDate(),
        passengers: { adults: 1, children: 0, infants: 0 }, scenario: "success",
      });
      const search = await client.call("GET", `/api/v1/flight-searches/${created.body.searchId}`);
      const offer = search.body.offers[0];
      const pkg = offer.farePackages[0];
      const quote = await client.call("POST", "/api/v1/flight-quotes", {
        searchId: created.body.searchId, offerId: offer.offerId, packageId: pkg.packageId,
      });
      const order = await client.call("POST", "/api/v1/orders", {
        quoteId: quote.body.quoteId,
        passengers: [{ type: "ADT", firstName: "Observable", lastName: "Testperson", dateOfBirth: "1990-05-05" }],
        contact: { name: "Observable Testperson", email: "qa-observable@example.com", phone: "0909999888" },
        acceptedTerms: true,
      }, { "Idempotency-Key": "k-obs-1" });
      expect(order.status).toBe(201);
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
    }
    expect(lines.length).toBeGreaterThan(0);
    const joined = lines.join("\n");
    for (const secret of ["qa-observable@example.com", "Observable", "Testperson", "0909999888", "1990-05-05"]) {
      expect(joined).not.toContain(secret);
    }
    // Every captured line is a structured access-log object with fixed keys only.
    for (const line of lines) {
      const parsed = JSON.parse(line);
      expect(Object.keys(parsed).sort()).toEqual(
        ["durationMs", "level", "method", "msg", "route", "status", "traceId"],
      );
    }
  });
});

describe("worker health alerts (OTA-039)", () => {
  const now = Date.parse("2026-12-12T03:00:00.000Z");
  const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
  const empty = {
    pending: 0, dispatching: 0, unknown: 0, retrievePending: 0,
    oldestPendingAt: null, oldestDispatchingAt: null, oldestRetrievePendingAt: null,
  };

  it("alerts WORKER_DOWN when heartbeat is missing or stale, clears when fresh", async () => {
    const { evaluateWorkerHealth } = await import("../src/observability.js");
    const missing = evaluateWorkerHealth({ lastHeartbeatAt: null, workerCount: 0, outbox: empty }, undefined, now);
    expect(missing.status).toBe("alert");
    expect(missing.alerts.map((a) => a.type)).toEqual(["WORKER_DOWN"]);
    const stale = evaluateWorkerHealth({ lastHeartbeatAt: iso(60_000), workerCount: 1, outbox: empty }, undefined, now);
    expect(stale.alerts.map((a) => a.type)).toEqual(["WORKER_DOWN"]);
    expect(stale.heartbeatAgeMs).toBe(60_000);
    const fresh = evaluateWorkerHealth({ lastHeartbeatAt: iso(1_000), workerCount: 1, outbox: empty }, undefined, now);
    expect(fresh.status).toBe("ok");
    expect(fresh.alerts).toEqual([]);
  });

  it("alerts on aged outbox and abandoned DISPATCHING lock, clears after drain", async () => {
    const { evaluateWorkerHealth } = await import("../src/observability.js");
    const stuck = evaluateWorkerHealth({
      lastHeartbeatAt: iso(1_000), workerCount: 1,
      outbox: { ...empty, pending: 2, dispatching: 1, retrievePending: 1,
        oldestPendingAt: iso(120_000), oldestDispatchingAt: iso(90_000),
        oldestRetrievePendingAt: iso(45_000) },
    }, undefined, now);
    expect(stuck.alerts.map((a) => a.type)).toEqual(["OUTBOX_AGE_EXCEEDED", "ABANDONED_LOCK"]);
    expect(stuck.outbox.oldestPendingAgeMs).toBe(120_000);
    // Worker drained the queue: same evaluator, no latched alerts.
    const drained = evaluateWorkerHealth({ lastHeartbeatAt: iso(500), workerCount: 1, outbox: empty }, undefined, now);
    expect(drained.status).toBe("ok");
    expect(drained.alerts).toEqual([]);
  });

  it("workerHealthConfigFromEnv falls back on invalid values", async () => {
    const { workerHealthConfigFromEnv, DEFAULT_WORKER_HEALTH_CONFIG } = await import("../src/observability.js");
    expect(workerHealthConfigFromEnv({ WORKER_HEARTBEAT_STALE_MS: "x" } as NodeJS.ProcessEnv))
      .toEqual(DEFAULT_WORKER_HEALTH_CONFIG);
    expect(workerHealthConfigFromEnv({ OUTBOX_AGE_ALERT_MS: "60000" } as NodeJS.ProcessEnv).outboxAgeAlertMs)
      .toBe(60_000);
  });
});
