/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * OTA-053 (#54): payment transaction creation on the fake gateway.
 *
 * Default is OFF (404, the OTA-045 behaviour); PAYMENT_GATEWAY_MODE=fake
 * (injected here) opens exactly one OPEN transaction per HELD, unblocked
 * order — two tabs share it, an expired one is replaced, the amount is
 * the server snapshot, and the session can never outlive the hold
 * deadline minus the 10-minute safety buffer. Fake + production must
 * refuse to start. No real gateway, no real money anywhere here.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { DEFAULT_SYSTEM_CONFIG, type SystemConfig } from "@ota/contracts";
import { createApp } from "../src/app.js";
import { resolvePaymentGatewayMode } from "../src/payment-gateway.js";
import { InMemoryStore, StoreError } from "../src/store.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MIN = 60_000;

const servers: Server[] = [];
afterAll(() => servers.forEach((s) => s.close()));

async function start(store: InMemoryStore, options?: Parameters<typeof createApp>[2]) {
  // OTA-054: fake mode also requires the IPN merchant/secret pair
  // (fail-fast); inject fake test values unless a test overrides them.
  const merged = options?.paymentGatewayMode === "fake" && !options.paymentGatewayIpn
    ? { ...options, paymentGatewayIpn: {
        merchantId: "fake-merchant-053", secret: "fake-ipn-secret-053-test-only",
      } }
    : options;
  const server = createApp(store, undefined, merged).listen(0);
  servers.push(server);
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("no address");
  const base = `http://127.0.0.1:${address.port}`;
  const newClient = async () => {
    const res = await fetch(`${base}/api/v1/session`);
    const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
    const session = await res.json();
    const call = async (
      method: string, path: string, body?: unknown,
      headers: Record<string, string> = {},
    ) => {
      const r = await fetch(`${base}${path}`, {
        method,
        headers: {
          "content-type": "application/json", cookie,
          ...(method === "POST" ? { "x-csrf-token": session.csrfToken } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: r.status, body: await r.json().catch(() => null) as any };
    };
    return { call, cookie, csrfToken: session.csrfToken as string,
      sessionId: cookie.split("=")[1].split(".")[0] };
  };
  return { base, newClient };
}

const futureDate = () =>
  new Date(Date.now() + 14 * 24 * 3600_000).toISOString().slice(0, 10);

/** Create a DRAFT order through the real HTTP flow, then let the test
 *  simulate the worker's hold outcome on the stored record. */
async function createOrder(
  store: InMemoryStore,
  newClient: Awaited<ReturnType<typeof start>>["newClient"],
) {
  const client = await newClient();
  const created = await client.call("POST", "/api/v1/flight-searches", {
    origin: "HAN", destination: "SGN", departureDate: futureDate(),
    passengers: { adults: 1, children: 0, infants: 0 }, scenario: "success",
  });
  expect(created.status).toBe(202);
  const search = await client.call("GET", `/api/v1/flight-searches/${created.body.searchId}`);
  const offer = search.body.offers[0];
  const quote = await client.call("POST", "/api/v1/flight-quotes", {
    searchId: created.body.searchId, offerId: offer.offerId,
    packageId: offer.farePackages[0].packageId,
  });
  expect(quote.status).toBe(201);
  const order = await client.call("POST", "/api/v1/orders", {
    quoteId: quote.body.quoteId,
    passengers: [{ type: "ADT", firstName: "Van A", lastName: "Nguyen", dateOfBirth: "1990-01-01" }],
    contact: { name: "Nguyen Van A", email: "a@example.com", phone: "0901234567" },
    acceptedTerms: true,
  }, { "Idempotency-Key": `ota053-${Math.random()}` });
  expect(order.status).toBe(201);
  const record = await store.getOrder(order.body.orderId, client.sessionId);
  expect(record).not.toBeNull();
  return { client, order: order.body, record: record! };
}

/** Simulate the worker recording a hold with the given deadline. */
function makeHeld(
  record: Awaited<ReturnType<typeof createOrder>>["record"],
  deadlineMsFromNow: number,
  opts: { payByMsFromNow?: number | null } = {},
) {
  const deadline = new Date(Date.now() + deadlineMsFromNow).toISOString();
  record.status = "HELD";
  record.holdUntil = deadline;
  record.payBy = opts.payByMsFromNow === undefined
    ? deadline
    : opts.payByMsFromNow === null
      ? null
      : new Date(Date.now() + opts.payByMsFromNow).toISOString();
  return deadline;
}

const payPath = (orderId: string) => `/api/v1/orders/${orderId}/payment-transactions`;

describe("resolvePaymentGatewayMode (OTA-053)", () => {
  it("is disabled by default and for any non-fake value", () => {
    for (const env of [{}, { PAYMENT_GATEWAY_MODE: "" },
      { PAYMENT_GATEWAY_MODE: "true" }, { PAYMENT_GATEWAY_MODE: "stripe" },
      { PAYMENT_GATEWAY_MODE: "FAKE" }]) {
      expect(resolvePaymentGatewayMode(undefined, env)).toBe("disabled");
    }
    expect(resolvePaymentGatewayMode(undefined,
      { PAYMENT_GATEWAY_MODE: "fake" })).toBe("fake");
    expect(resolvePaymentGatewayMode("disabled",
      { PAYMENT_GATEWAY_MODE: "fake" })).toBe("disabled");
  });

  it("refuses fake mode in production, from env or injection", () => {
    expect(() => resolvePaymentGatewayMode(undefined, {
      NODE_ENV: "production", PAYMENT_GATEWAY_MODE: "fake",
    })).toThrow(/PAYMENT_GATEWAY_MODE=fake is refused/);
    expect(() => resolvePaymentGatewayMode("fake",
      { NODE_ENV: "production" })).toThrow(/refused/);
    expect(resolvePaymentGatewayMode(undefined,
      { NODE_ENV: "production" })).toBe("disabled");
  });
});

describe("createApp startup guard (OTA-053)", () => {
  const saved = { ...process.env };
  afterEach(() => {
    for (const k of ["NODE_ENV", "PAYMENT_GATEWAY_MODE", "SESSION_SECRET", "PII_ENCRYPTION_KEY",
      "ALLOW_FAKE_FLIGHT_PROVIDER_DEMO"]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("production + PAYMENT_GATEWAY_MODE=fake fails fast at createApp", () => {
    process.env.NODE_ENV = "production";
    process.env.ALLOW_FAKE_FLIGHT_PROVIDER_DEMO = "true"; // OTA-006 demo opt-in
    process.env.PAYMENT_GATEWAY_MODE = "fake";
    process.env.SESSION_SECRET = "test-only-session-secret";
    expect(() => createApp(new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } }))).toThrow(/refused/);
    expect(() => createApp(new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } }), undefined,
      { paymentGatewayMode: "fake" })).toThrow(/refused/);
  });

  it("production without fake mode starts normally", () => {
    process.env.NODE_ENV = "production";
    process.env.ALLOW_FAKE_FLIGHT_PROVIDER_DEMO = "true"; // OTA-006 demo opt-in
    delete process.env.PAYMENT_GATEWAY_MODE;
    process.env.SESSION_SECRET = "test-only-session-secret";
    process.env.PII_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64"); // OTA-068
    expect(() => createApp(new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } }))).not.toThrow();
  });
});

describe("endpoint disabled by default (OTA-053 keeps OTA-045)", () => {
  let store: InMemoryStore;
  let ctx: Awaited<ReturnType<typeof start>>;
  beforeAll(async () => {
    store = new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } });
    ctx = await start(store, { paymentGatewayMode: "disabled" });
  });

  it("404 NOT_FOUND even for a HELD order, nothing created", async () => {
    const { client, order, record } = await createOrder(store, ctx.newClient);
    makeHeld(record, 60 * MIN);
    const res = await client.call("POST", payPath(order.orderId), {});
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("NOT_FOUND");
    expect(store.paymentTransactionsFor(order.orderId)).toEqual([]);
  });
});

describe("fake gateway (OTA-053)", () => {
  let store: InMemoryStore;
  let ctx: Awaited<ReturnType<typeof start>>;
  beforeAll(async () => {
    store = new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } });
    ctx = await start(store, { paymentGatewayMode: "fake" });
  });

  it("creates one OPEN transaction: 201, server amount, fake redirect, 15m expiry", async () => {
    const { client, order, record } = await createOrder(store, ctx.newClient);
    makeHeld(record, 60 * MIN);
    const before = Date.now();
    const res = await client.call("POST", payPath(order.orderId), {});
    expect(res.status).toBe(201);
    expect(res.body.paymentTransactionId).toMatch(UUID_RE);
    expect(res.body.orderId).toBe(order.orderId);
    expect(res.body.amountVnd).toBe(order.totalPriceVnd);
    expect(res.body.currency).toBe("VND");
    expect(res.body.status).toBe("OPEN");
    expect(res.body.gateway).toBe("fake");
    expect(res.body.redirectUrl)
      .toBe(`https://fake-gateway.invalid/pay/${res.body.paymentTransactionId}`);
    expect(res.body.reused).toBe(false);
    const expires = new Date(res.body.expiresAt).getTime();
    expect(expires).toBeGreaterThan(before + 14 * MIN);
    expect(expires).toBeLessThanOrEqual(Date.now() + 15 * MIN);
    expect(new Date(res.body.createdAt).getTime()).toBeGreaterThanOrEqual(before);
    // Creation event recorded exactly once.
    const events = await store.listOrderEvents(order.orderId, client.sessionId);
    expect(events.filter((e) => e.type === "PAYMENT_TRANSACTION_CREATED"))
      .toHaveLength(1);
  });

  it("expiry is capped at deadline minus the 10m safety buffer (payBy wins)", async () => {
    const { client, order, record } = await createOrder(store, ctx.newClient);
    // holdUntil far away, payBy in 20m -> expires at payBy - 10m.
    const payBy = makeHeld(record, 120 * MIN, { payByMsFromNow: 20 * MIN });
    void payBy;
    const res = await client.call("POST", payPath(order.orderId), {});
    expect(res.status).toBe(201);
    const expected = new Date(record.payBy!).getTime() - 10 * MIN;
    expect(Math.abs(new Date(res.body.expiresAt).getTime() - expected))
      .toBeLessThan(1000);
  });

  it("falls back to holdUntil when payBy is null", async () => {
    const { client, order, record } = await createOrder(store, ctx.newClient);
    makeHeld(record, 20 * MIN, { payByMsFromNow: null });
    const res = await client.call("POST", payPath(order.orderId), {});
    expect(res.status).toBe(201);
    const expected = new Date(record.holdUntil!).getTime() - 10 * MIN;
    expect(Math.abs(new Date(res.body.expiresAt).getTime() - expected))
      .toBeLessThan(1000);
  });

  it("two tabs share one transaction: 201 then 200 reused, same id, one event", async () => {
    const { client, order, record } = await createOrder(store, ctx.newClient);
    makeHeld(record, 60 * MIN);
    const first = await client.call("POST", payPath(order.orderId), {});
    const second = await client.call("POST", payPath(order.orderId), {});
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body.reused).toBe(true);
    expect(second.body.paymentTransactionId).toBe(first.body.paymentTransactionId);
    expect(second.body.expiresAt).toBe(first.body.expiresAt);
    expect(store.paymentTransactionsFor(order.orderId)).toHaveLength(1);
    const events = await store.listOrderEvents(order.orderId, client.sessionId);
    expect(events.filter((e) => e.type === "PAYMENT_TRANSACTION_CREATED"))
      .toHaveLength(1);
  });

  it("concurrent calls still create exactly one transaction", async () => {
    const { client, order, record } = await createOrder(store, ctx.newClient);
    makeHeld(record, 60 * MIN);
    const [a, b] = await Promise.all([
      client.call("POST", payPath(order.orderId), {}),
      client.call("POST", payPath(order.orderId), {}),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.body.paymentTransactionId).toBe(b.body.paymentTransactionId);
    expect(store.paymentTransactionsFor(order.orderId)).toHaveLength(1);
  });

  it("client-sent amount/currency never governs the transaction", async () => {
    const { client, order, record } = await createOrder(store, ctx.newClient);
    makeHeld(record, 60 * MIN);
    const res = await client.call("POST", payPath(order.orderId), {
      amount: 1, amountVnd: 1, totalPriceVnd: 1, currency: "USD",
    });
    expect(res.status).toBe(201);
    expect(res.body.amountVnd).toBe(order.totalPriceVnd);
    expect(res.body.currency).toBe("VND");
  });

  it("deadline inside the safety buffer -> 422, nothing created", async () => {
    const { client, order, record } = await createOrder(store, ctx.newClient);
    makeHeld(record, 9 * MIN);
    const res = await client.call("POST", payPath(order.orderId), {});
    expect(res.status).toBe(422);
    expect(res.body.code).toBe("PAYMENT_DEADLINE_TOO_CLOSE");
    expect(store.paymentTransactionsFor(order.orderId)).toEqual([]);
  });

  it("not HELD yet -> 422 PAYMENT_ORDER_NOT_HELD, nothing created", async () => {
    const { client, order } = await createOrder(store, ctx.newClient);
    const res = await client.call("POST", payPath(order.orderId), {});
    expect(res.status).toBe(422);
    expect(res.body.code).toBe("PAYMENT_ORDER_NOT_HELD");
    expect(store.paymentTransactionsFor(order.orderId)).toEqual([]);
  });

  it("blocked orders -> 422 PAYMENT_BLOCKED (PARTIAL, schedule, price mismatch)", async () => {
    const partial = await createOrder(store, ctx.newClient);
    makeHeld(partial.record, 60 * MIN);
    partial.record.status = "PARTIAL";
    const schedule = await createOrder(store, ctx.newClient);
    makeHeld(schedule.record, 60 * MIN);
    schedule.record.scheduleChangedAt = new Date().toISOString();
    const mismatch = await createOrder(store, ctx.newClient);
    makeHeld(mismatch.record, 60 * MIN);
    mismatch.record.priceMismatchAt = new Date().toISOString();
    for (const c of [partial, schedule, mismatch]) {
      const res = await c.client.call("POST", payPath(c.order.orderId), {});
      expect(res.status).toBe(422);
      expect(res.body.code).toBe("PAYMENT_BLOCKED");
      expect(store.paymentTransactionsFor(c.order.orderId)).toEqual([]);
    }
  });

  it("an order blocked after opening does not hand the session out again", async () => {
    const { client, order, record } = await createOrder(store, ctx.newClient);
    makeHeld(record, 60 * MIN);
    const first = await client.call("POST", payPath(order.orderId), {});
    expect(first.status).toBe(201);
    record.scheduleChangedAt = new Date().toISOString();
    const res = await client.call("POST", payPath(order.orderId), {});
    expect(res.status).toBe(422);
    expect(res.body.code).toBe("PAYMENT_BLOCKED");
  });

  it("wrong session and unknown order both 404", async () => {
    const { order, record } = await createOrder(store, ctx.newClient);
    makeHeld(record, 60 * MIN);
    const stranger = await ctx.newClient();
    const wrong = await stranger.call("POST", payPath(order.orderId), {});
    expect(wrong.status).toBe(404);
    expect(wrong.body.code).toBe("NOT_FOUND");
    const missing = await stranger.call(
      "POST", payPath("00000000-0000-4000-8000-000000000053"), {});
    expect(missing.status).toBe(404);
    expect(store.paymentTransactionsFor(order.orderId)).toEqual([]);
  });

  it("missing CSRF token -> 403 CSRF_FAILED, nothing created", async () => {
    const { client, order, record } = await createOrder(store, ctx.newClient);
    makeHeld(record, 60 * MIN);
    const noCsrf = await fetch(`${ctx.base}${payPath(order.orderId)}`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: client.cookie },
      body: "{}",
    });
    expect(noCsrf.status).toBe(403);
    expect((await noCsrf.json()).code).toBe("CSRF_FAILED");
    const noSession = await fetch(`${ctx.base}${payPath(order.orderId)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(noSession.status).toBe(403);
    expect(store.paymentTransactionsFor(order.orderId)).toEqual([]);
  });

  it("fake mode does not advertise payment: capability guard untouched", async () => {
    const flagsOn: SystemConfig = {
      ...DEFAULT_SYSTEM_CONFIG,
      featureFlags: { hold: true, payment: true, ticketing: true },
    };
    const guarded = await start(new InMemoryStore(flagsOn),
      { paymentGatewayMode: "fake" });
    const client = await guarded.newClient();
    const cfg = await client.call("GET", "/api/v1/system-config");
    expect(cfg.body.featureFlags).toEqual({
      hold: true, payment: false, ticketing: false,
    });
  });
});

describe("store expiry semantics with an explicit clock (OTA-053)", () => {
  let store: InMemoryStore;
  let ctx: Awaited<ReturnType<typeof start>>;
  beforeAll(async () => {
    store = new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } });
    ctx = await start(store, { paymentGatewayMode: "fake" });
  });

  it("expired OPEN is marked EXPIRED and replaced; reuse before expiry", async () => {
    const { client, order, record } = await createOrder(store, ctx.newClient);
    const t0 = Date.now();
    record.status = "HELD";
    record.holdUntil = new Date(t0 + 120 * MIN).toISOString();
    record.payBy = record.holdUntil;
    const first = await store.createOrReusePaymentTransaction(
      order.orderId, client.sessionId, new Date(t0).toISOString());
    expect(first.reused).toBe(false);
    const again = await store.createOrReusePaymentTransaction(
      order.orderId, client.sessionId, new Date(t0 + 5 * MIN).toISOString());
    expect(again.reused).toBe(true);
    expect(again.transaction.paymentTransactionId)
      .toBe(first.transaction.paymentTransactionId);
    // 16 minutes in, the first session (15m TTL) is dead: a fresh one
    // is created and the old row is EXPIRED, never reused.
    const replaced = await store.createOrReusePaymentTransaction(
      order.orderId, client.sessionId, new Date(t0 + 16 * MIN).toISOString());
    expect(replaced.reused).toBe(false);
    expect(replaced.transaction.paymentTransactionId)
      .not.toBe(first.transaction.paymentTransactionId);
    const rows = store.paymentTransactionsFor(order.orderId);
    expect(rows.map((r) => r.status)).toEqual(["EXPIRED", "OPEN"]);
    const events = await store.listOrderEvents(order.orderId, client.sessionId);
    expect(events.filter((e) => e.type === "PAYMENT_TRANSACTION_CREATED"))
      .toHaveLength(2);
  });

  it("deadline exactly at the buffer is too close; one second past it opens", async () => {
    const { client, order, record } = await createOrder(store, ctx.newClient);
    const t0 = Date.now();
    record.status = "HELD";
    record.holdUntil = new Date(t0 + 10 * MIN).toISOString();
    record.payBy = record.holdUntil;
    await expect(store.createOrReusePaymentTransaction(
      order.orderId, client.sessionId, new Date(t0).toISOString(),
    )).rejects.toMatchObject({ status: 422, code: "PAYMENT_DEADLINE_TOO_CLOSE" });
    expect(store.paymentTransactionsFor(order.orderId)).toEqual([]);

    record.holdUntil = new Date(t0 + 10 * MIN + 1000).toISOString();
    record.payBy = record.holdUntil;
    const opened = await store.createOrReusePaymentTransaction(
      order.orderId, client.sessionId, new Date(t0).toISOString());
    expect(opened.transaction.expiresAt)
      .toBe(new Date(t0 + 1000).toISOString());
  });

  it("HELD without any deadline -> 422 PAYMENT_DEADLINE_MISSING", async () => {
    const { client, order, record } = await createOrder(store, ctx.newClient);
    record.status = "HELD";
    record.holdUntil = null;
    record.payBy = null;
    const err = await store.createOrReusePaymentTransaction(
      order.orderId, client.sessionId, new Date().toISOString(),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreError);
    expect(err).toMatchObject({ status: 422, code: "PAYMENT_DEADLINE_MISSING" });
    expect(store.paymentTransactionsFor(order.orderId)).toEqual([]);
  });
});

describe("#171 provider QR already collected: no gateway session on top", () => {
  let store: InMemoryStore;
  let ctx: Awaited<ReturnType<typeof start>>;
  beforeAll(async () => {
    store = new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } });
    ctx = await start(store, { paymentGatewayMode: "fake" });
  });

  it("HELD + PAID-like provider status -> 409, nothing created, view blocked", async () => {
    const { client, order, record } = await createOrder(store, ctx.newClient);
    makeHeld(record, 60 * MIN);
    record.pnr = "FAKEPN";
    for (const status of ["PAID", " done ", "PAYMENT_SUCCESS"]) {
      record.providerPaymentStatus = status;
      const res = await client.call("POST", payPath(order.orderId), {});
      expect(res.status, status).toBe(409);
      expect(res.body.code, status).toBe("PAYMENT_ALREADY_COLLECTED");
    }
    expect(store.paymentTransactionsFor(order.orderId)).toEqual([]);
    const view = await client.call("GET", `/api/v1/orders/${order.orderId}`);
    expect(view.body.paymentBlocked).toBe(true);

    // Unpaid HELD control still opens a session.
    record.providerPaymentStatus = "PENDING_PAYMENT";
    const ok = await client.call("POST", payPath(order.orderId), {});
    expect(ok.status).toBe(201);
    expect((await client.call("GET", `/api/v1/orders/${order.orderId}`))
      .body.paymentBlocked).toBe(false);

    // Provider records payment after the session opened: the live
    // OPEN session is never handed back for a second payment.
    record.providerPaymentStatus = "PAID";
    const again = await client.call("POST", payPath(order.orderId), {});
    expect(again.status).toBe(409);
    expect(again.body.code).toBe("PAYMENT_ALREADY_COLLECTED");
    expect(store.paymentTransactionsFor(order.orderId)).toHaveLength(1);
  });

  it("provider-paid outranks blocked/not-held: never a 422 claiming unpaid", async () => {
    const { client, order, record } = await createOrder(store, ctx.newClient);
    makeHeld(record, 60 * MIN);
    record.providerPaymentStatus = "PAID";
    // Paid + price mismatch / schedule change: blocked wording would
    // claim "chưa thanh toán" — the 409 must win.
    record.priceMismatchAt = new Date().toISOString();
    let res = await client.call("POST", payPath(order.orderId), {});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("PAYMENT_ALREADY_COLLECTED");
    record.priceMismatchAt = null;
    record.scheduleChangedAt = new Date().toISOString();
    res = await client.call("POST", payPath(order.orderId), {});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("PAYMENT_ALREADY_COLLECTED");
    record.scheduleChangedAt = null;
    // Paid but not (yet) HELD: PARTIAL / AWAITING_PAYMENT alike.
    for (const status of ["PARTIAL", "AWAITING_PAYMENT"] as const) {
      record.status = status;
      res = await client.call("POST", payPath(order.orderId), {});
      expect(res.status, status).toBe(409);
      expect(res.body.code, status).toBe("PAYMENT_ALREADY_COLLECTED");
    }
    expect(store.paymentTransactionsFor(order.orderId)).toEqual([]);
    // Unpaid controls keep the old 422s.
    record.providerPaymentStatus = "PENDING_PAYMENT";
    record.status = "HELD";
    record.priceMismatchAt = new Date().toISOString();
    res = await client.call("POST", payPath(order.orderId), {});
    expect(res.status).toBe(422);
    expect(res.body.code).toBe("PAYMENT_BLOCKED");
    record.priceMismatchAt = null;
    record.status = "AWAITING_PAYMENT";
    res = await client.call("POST", payPath(order.orderId), {});
    expect(res.status).toBe(422);
    expect(res.body.code).toBe("PAYMENT_ORDER_NOT_HELD");
    expect(store.paymentTransactionsFor(order.orderId)).toEqual([]);
  });
});
