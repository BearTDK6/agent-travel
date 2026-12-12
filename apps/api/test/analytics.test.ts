/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * OTA-070 (#71): anonymous funnel analytics API. The validator is
 * the PII firewall (extra field = whole event rejected), counters
 * are aggregate-only, the dashboard read is staff-only, and the
 * beacon is per-IP rate-limited. No cookie/CSRF is needed to post
 * an event — and none is accepted as identity either.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { request, type Server } from "node:http";
import { gzipSync } from "node:zlib";
import { createApp } from "../src/app.js";
import { InMemoryStore } from "../src/store.js";
import {
  AnalyticsCounters, analyticsRateLimitFromEnv, validateAnalyticsEvent,
} from "../src/analytics.js";

describe("validateAnalyticsEvent (OTA-070)", () => {
  it("accepts allowlisted events with coarse dimensions", () => {
    expect(validateAnalyticsEvent({
      event: "quote_created", outcome: "price_changed",
      cabin: "ECONOMY", passengerBand: "3-4", leadDaysBand: "8-30",
    })).toEqual({
      event: "quote_created", outcome: "price_changed",
      cabin: "ECONOMY", passengerBand: "3-4", leadDaysBand: "8-30",
    });
    expect(validateAnalyticsEvent({ event: "ticket_issued", outcome: "ticketed" }))
      .toEqual({ event: "ticket_issued", outcome: "ticketed" });
  });

  it("rejects any extra field — ids, PII, money, URL, user-agent", () => {
    const base = { event: "hold_created", outcome: "held" };
    for (const extra of [
      { orderId: "ord-1" }, { searchId: "s-1" }, { sessionId: "sess-1" },
      { offerId: "o-1" }, { packageId: "p-1" }, { quoteId: "q-1" },
      { name: "Nguyen Van A" }, { email: "a@example.com" },
      { phone: "0901234567" }, { pnr: "ABC123" },
      { totalPriceVnd: 4283000 }, { url: "https://example.com/" },
      { hash: "#/don-hang/ord-1" }, { referrer: "https://example.com/" },
      { userAgent: "Mozilla/5.0" }, { note: "anything" },
    ]) {
      expect(validateAnalyticsEvent({ ...base, ...extra })).toBeNull();
    }
  });

  it("rejects unknown events, mismatched outcomes, bad dimensions", () => {
    expect(validateAnalyticsEvent({ event: "page_view", outcome: "results" })).toBeNull();
    expect(validateAnalyticsEvent({ event: "search_completed", outcome: "paid" })).toBeNull();
    expect(validateAnalyticsEvent({ event: "search_completed" })).toBeNull();
    expect(validateAnalyticsEvent({
      event: "search_completed", outcome: "results", cabin: "SUITE",
    })).toBeNull();
    expect(validateAnalyticsEvent({
      event: "search_completed", outcome: "results", passengerBand: 2,
    })).toBeNull();
    expect(validateAnalyticsEvent({
      event: "search_completed", outcome: "results", leadDaysBand: "2026-12-19",
    })).toBeNull();
    expect(validateAnalyticsEvent(null)).toBeNull();
    expect(validateAnalyticsEvent([])).toBeNull();
    expect(validateAnalyticsEvent("search_completed")).toBeNull();
  });

  it("env rate limit: default, override, 0 disables, garbage falls back", () => {
    expect(analyticsRateLimitFromEnv({})).toBe(60);
    expect(analyticsRateLimitFromEnv({ ANALYTICS_RATE_LIMIT_PER_MIN: "5" })).toBe(5);
    expect(analyticsRateLimitFromEnv({ ANALYTICS_RATE_LIMIT_PER_MIN: "0" })).toBe(0);
    expect(analyticsRateLimitFromEnv({ ANALYTICS_RATE_LIMIT_PER_MIN: "abc" })).toBe(60);
  });
});

describe("AnalyticsCounters (OTA-070)", () => {
  it("aggregates stages, outcomes, dimensions and conversions", () => {
    const counters = new AnalyticsCounters();
    const record = (body: unknown) => {
      const event = validateAnalyticsEvent(body);
      if (!event) throw new Error("test event must validate");
      counters.record(event);
    };
    for (let i = 0; i < 4; i++) {
      record({
        event: "search_completed", outcome: i === 3 ? "no_results" : "results",
        cabin: "ECONOMY", passengerBand: "2", leadDaysBand: "2-7",
      });
    }
    record({ event: "offer_selected", outcome: "selected", cabin: "ECONOMY" });
    record({ event: "offer_selected", outcome: "selected", cabin: "BUSINESS" });
    record({ event: "quote_created", outcome: "active" });
    record({ event: "quote_created", outcome: "price_changed" });
    record({ event: "hold_created", outcome: "held" });
    record({ event: "payment_completed", outcome: "paid" });
    // No ticket_issued yet.
    const snap = counters.snapshot();
    expect(snap.totalEvents).toBe(10);
    expect(snap.countingSince).toBeTruthy();
    const byEvent = Object.fromEntries(snap.stages.map((s) => [s.event, s]));
    expect(snap.stages.map((s) => s.event)).toEqual([
      "search_completed", "offer_selected", "quote_created",
      "hold_created", "payment_completed", "ticket_issued",
    ]);
    expect(byEvent.search_completed.count).toBe(4);
    expect(byEvent.search_completed.byOutcome).toEqual({ results: 3, no_results: 1 });
    expect(byEvent.search_completed.conversionFromPrevious).toBeNull();
    expect(byEvent.offer_selected.conversionFromPrevious).toBe(0.5);
    expect(byEvent.quote_created.byOutcome).toEqual({ active: 1, price_changed: 1 });
    expect(byEvent.hold_created.conversionFromPrevious).toBe(0.5);
    expect(byEvent.hold_created.conversionFromSearch).toBe(0.25);
    expect(byEvent.ticket_issued.count).toBe(0);
    expect(byEvent.ticket_issued.conversionFromPrevious).toBe(0);
    expect(snap.dimensions.cabin).toEqual({ ECONOMY: 5, BUSINESS: 1 });
    expect(snap.dimensions.passengerBand).toEqual({ "2": 4 });
    expect(snap.dimensions.leadDaysBand).toEqual({ "2-7": 4 });
    // Aggregate only: nothing identifier-shaped in the snapshot.
    expect(JSON.stringify(snap)).not.toMatch(/ord-|sess-|@example|0901234567/);
  });

  it("empty counters report null conversions, not NaN or fake zeros", () => {
    const snap = new AnalyticsCounters().snapshot();
    expect(snap.totalEvents).toBe(0);
    for (const stage of snap.stages) {
      expect(stage.count).toBe(0);
      expect(stage.conversionFromPrevious).toBeNull();
      expect(stage.conversionFromSearch).toBeNull();
    }
  });
});

describe("HTTP analytics endpoints (OTA-070)", () => {
  const STAFF_TOKEN = "analytics-test-staff-token-0123456789";
  let server: Server;
  let base: string;
  let savedEnv: string | undefined;

  beforeAll(async () => {
    savedEnv = process.env.SUPPORT_STAFF;
    process.env.SUPPORT_STAFF = `lead1:support_lead:${STAFF_TOKEN}`;
    server = createApp(new InMemoryStore(), undefined, {
      analyticsRateLimitPerMin: 5,
    }).listen(0);
    const address = server.address();
    if (typeof address !== "object" || address === null) throw new Error("no address");
    base = `http://127.0.0.1:${address.port}`;
  });
  afterAll(() => {
    server.close();
    if (savedEnv === undefined) delete process.env.SUPPORT_STAFF;
    else process.env.SUPPORT_STAFF = savedEnv;
  });

  const postEvent = (body: unknown) => fetch(`${base}/api/v1/analytics/events`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const getFunnel = (token?: string) => fetch(`${base}/api/v1/analytics/funnel`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });

  it("accepts an anonymous event without cookie/CSRF, counts it once", async () => {
    const res = await postEvent({
      event: "search_completed", outcome: "results", cabin: "ECONOMY",
    });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ accepted: true });
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-robots-tag")).toContain("noindex");
    // No session cookie is minted for the beacon.
    expect(res.headers.get("set-cookie")).toBeNull();

    const funnel = await getFunnel(STAFF_TOKEN);
    expect(funnel.status).toBe(200);
    expect(funnel.headers.get("cache-control")).toBe("no-store");
    const body = await funnel.json() as any;
    expect(body.totalEvents).toBe(1);
    expect(body.stages[0]).toMatchObject({ event: "search_completed", count: 1 });
  });

  it("rejects PII/extra fields with a generic 400 that echoes nothing", async () => {
    const res = await postEvent({
      event: "hold_created", outcome: "held",
      email: "a@example.com", orderId: "ord-secret-1",
    });
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).not.toContain("a@example.com");
    expect(text).not.toContain("ord-secret-1");
    const funnel = await (await getFunnel(STAFF_TOKEN)).json() as any;
    expect(funnel.totalEvents).toBe(1); // rejected event not counted
  });

  it("dashboard is staff-only: no token and wrong token both 401", async () => {
    expect((await getFunnel()).status).toBe(401);
    expect((await getFunnel("wrong-token-wrong-token")).status).toBe(401);
  });

  it("rate-limits the beacon per IP with 429 + Retry-After", async () => {
    // Limit is 5/min for this app; 2 posts already used above.
    let last: Response | null = null;
    for (let i = 0; i < 6; i++) {
      last = await postEvent({ event: "offer_selected", outcome: "selected" });
    }
    expect(last?.status).toBe(429);
    expect(Number(last?.headers.get("retry-after"))).toBeGreaterThan(0);
    const funnel = await (await getFunnel(STAFF_TOKEN)).json() as any;
    // 1 search + 3 selects accepted before the cap; spam not counted.
    expect(funnel.totalEvents).toBe(4);
  });
});

describe("analytics 2 KB body cap measures the parsed body (QA #131)", () => {
  // Content-Length alone is not proof of size: a chunked body carries
  // none and a gzipped body declares the compressed length, so both
  // used to slip a >2 KB event past the cap and get counted.
  const TOKEN = "qa131-cap-token-fake-000001";
  let server: Server;
  let port: number;
  let savedEnv: string | undefined;

  beforeAll(async () => {
    savedEnv = process.env.SUPPORT_STAFF;
    process.env.SUPPORT_STAFF = `lead1:support_lead:${TOKEN}`;
    server = createApp(new InMemoryStore(), undefined, {
      analyticsRateLimitPerMin: 100,
    }).listen(0);
    const address = server.address();
    if (typeof address !== "object" || address === null) throw new Error("no address");
    port = address.port;
  });
  afterAll(() => {
    server.close();
    if (savedEnv === undefined) delete process.env.SUPPORT_STAFF;
    else process.env.SUPPORT_STAFF = savedEnv;
  });

  const rawPost = (headers: Record<string, string>, chunks: (string | Buffer)[]) =>
    new Promise<number>((resolve, reject) => {
      const req = request({
        hostname: "127.0.0.1", port, path: "/api/v1/analytics/events",
        method: "POST", headers,
      }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      });
      req.on("error", reject);
      for (const chunk of chunks) req.write(chunk);
      req.end();
    });
  const totalEvents = async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/analytics/funnel`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    return ((await res.json()) as any).totalEvents as number;
  };
  // Valid allowlisted event padded past 2 KB with JSON whitespace.
  const padded = JSON.stringify({ event: "hold_created", outcome: "held" }) + " ".repeat(3000);

  it("rejects an oversized chunked body (no Content-Length)", async () => {
    const status = await rawPost(
      { "content-type": "application/json", "transfer-encoding": "chunked" },
      [padded.slice(0, 1000), padded.slice(1000)],
    );
    expect(status).toBe(413);
    expect(await totalEvents()).toBe(0);
  });

  it("rejects an oversized gzip body (small declared length)", async () => {
    const gz = gzipSync(Buffer.from(padded));
    expect(gz.length).toBeLessThan(2048);
    const status = await rawPost(
      {
        "content-type": "application/json", "content-encoding": "gzip",
        "content-length": String(gz.length),
      },
      [gz],
    );
    expect(status).toBe(413);
    expect(await totalEvents()).toBe(0);
  });

  it("still accepts a normal small event", async () => {
    const status = await rawPost(
      { "content-type": "application/json" },
      [JSON.stringify({ event: "hold_created", outcome: "held" })],
    );
    expect(status).toBe(202);
    expect(await totalEvents()).toBe(1);
  });
});
