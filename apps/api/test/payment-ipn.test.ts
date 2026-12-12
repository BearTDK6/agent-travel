/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * OTA-054 (#55): fake-gateway IPN callback verification.
 *
 * The callback is server-to-server (no session/CSRF): HMAC-SHA256 over
 * the canonical string + merchant id authenticate it, amount/currency
 * must match the server snapshot, and the first valid result applies
 * exactly once — repeats are idempotent, conflicts never flip a
 * terminal state, and every rejection is one generic 400 that writes
 * nothing. Fake gateway only: no real money, no ticketing (OTA-056).
 * All secrets/ids below are fake test values.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import {
  resolvePaymentGatewayIpnConfig,
  signPaymentIpn,
  verifyPaymentIpnSignature,
  type PaymentIpnSignedPayload,
} from "../src/payment-gateway.js";
import { InMemoryStore } from "../src/store.js";
import { DEFAULT_SYSTEM_CONFIG } from "@ota/contracts";

const MIN = 60_000;
const MERCHANT = "fake-merchant-054";
const SECRET = "fake-ipn-secret-054-test-only";
const IPN_PATH = "/api/v1/payment-gateway/ipn";

const servers: Server[] = [];
afterAll(() => servers.forEach((s) => s.close()));

async function start(store: InMemoryStore, options?: Parameters<typeof createApp>[2]) {
  const server = createApp(store, undefined, options).listen(0);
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
    return { call, cookie, sessionId: cookie.split("=")[1].split(".")[0] };
  };
  /** Raw gateway-style POST: no cookie, no CSRF token. */
  const ipn = async (body: unknown) => {
    const r = await fetch(`${base}${IPN_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null) as any };
  };
  return { base, newClient, ipn };
}

const futureDate = () =>
  new Date(Date.now() + 14 * 24 * 3600_000).toISOString().slice(0, 10);

/** HELD order + one OPEN fake transaction, via the real HTTP flow. */
async function openTransaction(
  store: InMemoryStore,
  ctx: Awaited<ReturnType<typeof start>>,
) {
  const client = await ctx.newClient();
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
  }, { "Idempotency-Key": `ota054-${Math.random()}` });
  expect(order.status).toBe(201);
  const record = await store.getOrder(order.body.orderId, client.sessionId);
  expect(record).not.toBeNull();
  record!.status = "HELD";
  record!.holdUntil = new Date(Date.now() + 60 * MIN).toISOString();
  record!.payBy = record!.holdUntil;
  const tx = await client.call(
    "POST", `/api/v1/orders/${order.body.orderId}/payment-transactions`, {});
  expect(tx.status).toBe(201);
  return { client, order: order.body, record: record!, tx: tx.body };
}

let gatewayRefSeq = 0;
/** A correctly signed IPN body for a transaction, with overrides. */
function signedIpn(
  tx: { paymentTransactionId: string; amountVnd: number },
  overrides: Partial<PaymentIpnSignedPayload> = {},
  secret: string = SECRET,
) {
  const payload: PaymentIpnSignedPayload = {
    merchantId: MERCHANT,
    paymentTransactionId: tx.paymentTransactionId,
    gatewayTransactionId: `fake-gw-${++gatewayRefSeq}`,
    amountVnd: tx.amountVnd,
    currency: "VND",
    status: "PAID",
    ...overrides,
  };
  return { ...payload, signature: signPaymentIpn(payload, secret) };
}

describe("IPN config + signature helpers (OTA-054)", () => {
  it("disabled mode needs no config; fake mode fails fast without it", () => {
    expect(resolvePaymentGatewayIpnConfig("disabled", undefined, {})).toBeNull();
    expect(() => resolvePaymentGatewayIpnConfig("fake", undefined, {}))
      .toThrow(/PAYMENT_GATEWAY_MERCHANT_ID and PAYMENT_GATEWAY_SECRET/);
    expect(() => resolvePaymentGatewayIpnConfig("fake", undefined, {
      PAYMENT_GATEWAY_MERCHANT_ID: MERCHANT, PAYMENT_GATEWAY_SECRET: "short",
    })).toThrow(/at least 16 characters/);
    expect(resolvePaymentGatewayIpnConfig("fake", undefined, {
      PAYMENT_GATEWAY_MERCHANT_ID: MERCHANT, PAYMENT_GATEWAY_SECRET: SECRET,
    })).toEqual({ merchantId: MERCHANT, secret: SECRET });
    expect(resolvePaymentGatewayIpnConfig("fake",
      { merchantId: MERCHANT, secret: SECRET }, {}))
      .toEqual({ merchantId: MERCHANT, secret: SECRET });
  });

  it("signature verifies only for the exact signed payload", () => {
    const payload: PaymentIpnSignedPayload = {
      merchantId: MERCHANT,
      paymentTransactionId: "00000000-0000-4000-8000-000000000054",
      gatewayTransactionId: "fake-gw-unit",
      amountVnd: 4283000, currency: "VND", status: "PAID",
    };
    const signature = signPaymentIpn(payload, SECRET);
    expect(signature).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyPaymentIpnSignature(payload, signature, SECRET)).toBe(true);
    expect(verifyPaymentIpnSignature(
      { ...payload, amountVnd: 1 }, signature, SECRET)).toBe(false);
    expect(verifyPaymentIpnSignature(payload, signature, "other-fake-secret-054"))
      .toBe(false);
    expect(verifyPaymentIpnSignature(payload, "not-hex", SECRET)).toBe(false);
    expect(verifyPaymentIpnSignature(payload, signature.toUpperCase(), SECRET))
      .toBe(false);
  });

  describe("createApp startup guard", () => {
    const saved = { ...process.env };
    afterEach(() => {
      for (const k of ["NODE_ENV", "PAYMENT_GATEWAY_MODE", "SESSION_SECRET",
        "PAYMENT_GATEWAY_MERCHANT_ID", "PAYMENT_GATEWAY_SECRET",
        "ALLOW_FAKE_FLIGHT_PROVIDER_DEMO"]) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    });

    it("fake mode without merchant/secret refuses to start", () => {
      delete process.env.PAYMENT_GATEWAY_MERCHANT_ID;
      delete process.env.PAYMENT_GATEWAY_SECRET;
      expect(() => createApp(new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } }), undefined,
        { paymentGatewayMode: "fake" })).toThrow(/PAYMENT_GATEWAY_SECRET/);
      process.env.PAYMENT_GATEWAY_MODE = "fake";
      expect(() => createApp(new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } }))).toThrow(/PAYMENT_GATEWAY_SECRET/);
    });

    it("fake mode with env merchant/secret starts; production+fake still refused", () => {
      process.env.PAYMENT_GATEWAY_MODE = "fake";
      process.env.PAYMENT_GATEWAY_MERCHANT_ID = MERCHANT;
      process.env.PAYMENT_GATEWAY_SECRET = SECRET;
      expect(() => createApp(new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } }))).not.toThrow();
      process.env.NODE_ENV = "production";
    process.env.ALLOW_FAKE_FLIGHT_PROVIDER_DEMO = "true"; // OTA-006 demo opt-in
      process.env.SESSION_SECRET = "test-only-session-secret";
      expect(() => createApp(new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } }))).toThrow(/refused/);
    });
  });
});

describe("fake-gateway IPN (OTA-054)", () => {
  let store: InMemoryStore;
  let ctx: Awaited<ReturnType<typeof start>>;
  beforeAll(async () => {
    store = new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } });
    ctx = await start(store, {
      paymentGatewayMode: "fake",
      paymentGatewayIpn: { merchantId: MERCHANT, secret: SECRET },
    });
  });

  const eventsOf = async (orderId: string, sessionId: string) =>
    store.listOrderEvents(orderId, sessionId);
  const storedTx = (orderId: string) => store.paymentTransactionsFor(orderId)[0];

  it("valid PAID callback (no session/CSRF) applies once, order stays HELD", async () => {
    const { client, order, record, tx } = await openTransaction(store, ctx);
    const body = signedIpn(tx);
    const res = await ctx.ipn(body);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      received: true,
      paymentTransactionId: tx.paymentTransactionId,
      status: "PAID",
      duplicate: false,
    });
    const stored = storedTx(order.orderId);
    expect(stored.status).toBe("PAID");
    expect(stored.gatewayTransactionId).toBe(body.gatewayTransactionId);
    expect(stored.resultAt).not.toBeNull();
    // Recorded on the transaction only: no ticketing, order untouched.
    expect(record.status).toBe("HELD");
    const events = await eventsOf(order.orderId, client.sessionId);
    const paid = events.filter((e) => e.type === "PAYMENT_TRANSACTION_PAID");
    expect(paid).toHaveLength(1);
    expect(paid[0].payload).toMatchObject({
      paymentTransactionId: tx.paymentTransactionId,
      gatewayTransactionId: body.gatewayTransactionId,
      amountVnd: tx.amountVnd, currency: "VND", status: "PAID",
    });
    // No signature/secret in the event payload.
    expect(JSON.stringify(paid[0].payload)).not.toContain(body.signature);
    expect(JSON.stringify(paid[0].payload)).not.toContain(SECRET);
  });

  it("exact repeat is idempotent: 200 duplicate, still one event", async () => {
    const { client, order, tx } = await openTransaction(store, ctx);
    const body = signedIpn(tx);
    expect((await ctx.ipn(body)).body.duplicate).toBe(false);
    const repeat = await ctx.ipn(body);
    expect(repeat.status).toBe(200);
    expect(repeat.body.duplicate).toBe(true);
    expect(storedTx(order.orderId).status).toBe("PAID");
    const events = await eventsOf(order.orderId, client.sessionId);
    expect(events.filter((e) => e.type === "PAYMENT_TRANSACTION_PAID"))
      .toHaveLength(1);
  });

  it("concurrent identical callbacks apply exactly once", async () => {
    const { client, order, tx } = await openTransaction(store, ctx);
    const body = signedIpn(tx);
    const results = await Promise.all(
      Array.from({ length: 5 }, () => ctx.ipn(body)));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(results.filter((r) => r.body.duplicate === false)).toHaveLength(1);
    expect(results.filter((r) => r.body.duplicate === true)).toHaveLength(4);
    const events = await eventsOf(order.orderId, client.sessionId);
    expect(events.filter((e) => e.type === "PAYMENT_TRANSACTION_PAID"))
      .toHaveLength(1);
  });

  it("FAILED applies, its repeat duplicates, a later PAID conflicts (no flip)", async () => {
    const { client, order, tx } = await openTransaction(store, ctx);
    const failed = signedIpn(tx, { status: "FAILED" });
    const res = await ctx.ipn(failed);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "FAILED", duplicate: false });
    expect((await ctx.ipn(failed)).body.duplicate).toBe(true);

    const conflict = await ctx.ipn(signedIpn(tx, {
      status: "PAID", gatewayTransactionId: failed.gatewayTransactionId,
    }));
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("PAYMENT_IPN_CONFLICT");
    expect(storedTx(order.orderId).status).toBe("FAILED");
    const events = await eventsOf(order.orderId, client.sessionId);
    expect(events.filter((e) => e.type === "PAYMENT_TRANSACTION_FAILED"))
      .toHaveLength(1);
    expect(events.filter((e) => e.type === "PAYMENT_TRANSACTION_PAID"))
      .toHaveLength(0);
  });

  it("after FAILED the customer can open a fresh transaction", async () => {
    const { client, order, tx } = await openTransaction(store, ctx);
    expect((await ctx.ipn(signedIpn(tx, { status: "FAILED" }))).status).toBe(200);
    const reopened = await client.call(
      "POST", `/api/v1/orders/${order.orderId}/payment-transactions`, {});
    expect(reopened.status).toBe(201);
    expect(reopened.body.reused).toBe(false);
    expect(reopened.body.paymentTransactionId).not.toBe(tx.paymentTransactionId);
    expect(store.paymentTransactionsFor(order.orderId).map((t) => t.status))
      .toEqual(["FAILED", "OPEN"]);
  });

  it("PAID then FAILED (or PAID with a new gateway ref) never flips", async () => {
    const { order, tx } = await openTransaction(store, ctx);
    const paid = signedIpn(tx);
    expect((await ctx.ipn(paid)).status).toBe(200);
    const lateFailed = await ctx.ipn(signedIpn(tx, {
      status: "FAILED", gatewayTransactionId: paid.gatewayTransactionId,
    }));
    expect(lateFailed.status).toBe(409);
    const secondPaid = await ctx.ipn(signedIpn(tx)); // new gateway ref
    expect(secondPaid.status).toBe(409);
    const stored = storedTx(order.orderId);
    expect(stored.status).toBe("PAID");
    expect(stored.gatewayTransactionId).toBe(paid.gatewayTransactionId);
  });

  it("every rejection is the same generic 400 and writes nothing", async () => {
    const { client, order, tx } = await openTransaction(store, ctx);
    const good = signedIpn(tx);
    const cases: unknown[] = [
      // Wrong signature (signed with another secret).
      signedIpn(tx, {}, "attacker-fake-secret-054"),
      // Amount tampered after signing.
      { ...good, amountVnd: tx.amountVnd - 1000 },
      // Correctly signed but wrong merchant / amount / currency.
      signedIpn(tx, { merchantId: "fake-merchant-other" }),
      signedIpn(tx, { amountVnd: tx.amountVnd + 1000 }),
      signedIpn(tx, { currency: "USD" }),
      // Unknown transaction, correctly signed.
      signedIpn({ paymentTransactionId: "00000000-0000-4000-8000-000000000054",
        amountVnd: tx.amountVnd }),
      // Missing / malformed fields.
      { ...good, signature: undefined },
      { merchantId: MERCHANT },
      { ...good, status: "SUCCESS" },
      { ...good, amountVnd: tx.amountVnd + 0.5 },
      { ...good, paymentTransactionId: "not-a-uuid" },
      ["not", "an", "object"],
    ];
    const bodies: any[] = [];
    for (const body of cases) {
      const res = await ctx.ipn(body);
      expect(res.status).toBe(400);
      bodies.push(res.body);
    }
    // One generic error: identical code/message, no transaction facts.
    for (const body of bodies) {
      expect(body.code).toBe("PAYMENT_IPN_REJECTED");
      expect(body.message).toBe(bodies[0].message);
      expect(JSON.stringify(body)).not.toContain(tx.paymentTransactionId);
      expect(JSON.stringify(body)).not.toContain(String(tx.amountVnd));
    }
    const stored = storedTx(order.orderId);
    expect(stored.status).toBe("OPEN");
    expect(stored.gatewayTransactionId).toBeNull();
    expect(stored.resultAt).toBeNull();
    const events = await eventsOf(order.orderId, client.sessionId);
    expect(events.filter((e) => e.type.startsWith("PAYMENT_TRANSACTION_P") ||
      e.type === "PAYMENT_TRANSACTION_FAILED")).toHaveLength(0);
    // And the genuine callback still applies afterwards.
    expect((await ctx.ipn(good)).status).toBe(200);
    expect(storedTx(order.orderId).status).toBe("PAID");
  });

  it("a gateway reference already recorded elsewhere cannot be reused", async () => {
    const first = await openTransaction(store, ctx);
    const paid = signedIpn(first.tx);
    expect((await ctx.ipn(paid)).status).toBe(200);
    const second = await openTransaction(store, ctx);
    const reuse = await ctx.ipn(signedIpn(second.tx, {
      gatewayTransactionId: paid.gatewayTransactionId,
    }));
    expect(reuse.status).toBe(400);
    expect(reuse.body.code).toBe("PAYMENT_IPN_REJECTED");
    expect(storedTx(second.order.orderId).status).toBe("OPEN");
  });

  it("late PAID on EXPIRED / expired-OPEN becomes LATE_PAID (OTA-055), late FAILED rejects", async () => {
    const fresh = await openTransaction(store, ctx);
    // Sweep the live OPEN one by asking the store at a future clock
    // (OTA-053 expiry): old row EXPIRED, replacement OPEN.
    const replaced = await store.createOrReusePaymentTransaction(
      fresh.order.orderId, fresh.client.sessionId,
      new Date(Date.now() + 16 * MIN).toISOString());
    expect(replaced.reused).toBe(false);
    const rows = store.paymentTransactionsFor(fresh.order.orderId);
    expect(rows.map((r) => r.status)).toEqual(["EXPIRED", "OPEN"]);
    // OTA-055 supersedes the OTA-054 rejection: a verified PAID for
    // the EXPIRED row is money really paid — recorded as LATE_PAID,
    // acknowledged PAID, handed to an unassigned support case, order
    // status untouched. Full coverage in payment-reconciliation.test.
    const expiredTx = rows[0];
    const resExpired = await ctx.ipn(signedIpn(expiredTx));
    expect(resExpired.status).toBe(200);
    expect(resExpired.body).toMatchObject({ status: "PAID", duplicate: false });
    expect(store.paymentTransactionsFor(fresh.order.orderId)[0].status)
      .toBe("LATE_PAID");
    expect(fresh.record.status).toBe("HELD");
    expect(fresh.record.supportEscalatedAt).not.toBeNull();
    const supportCase = await store.getSupportCase(fresh.order.orderId);
    expect(supportCase?.assignee).toBeNull();
    // PAID arriving after the OPEN row's expiry (store clock): also
    // LATE_PAID, never a plain PAID and never rejected.
    const openTx = rows[1];
    const late = await store.applyPaymentIpn({
      paymentTransactionId: openTx.paymentTransactionId,
      gatewayTransactionId: "fake-gw-too-late",
      amountVnd: openTx.amountVnd, currency: "VND", status: "PAID",
      nowIso: new Date(new Date(openTx.expiresAt).getTime() + 1000).toISOString(),
    });
    expect(late.outcome).toBe("APPLIED");
    expect(late.transaction?.status).toBe("LATE_PAID");
    const events = await eventsOf(fresh.order.orderId, fresh.client.sessionId);
    expect(events.filter((e) => e.type === "PAYMENT_TRANSACTION_PAID"))
      .toHaveLength(0);
    expect(events.filter((e) => e.type === "PAYMENT_LATE_PAID"))
      .toHaveLength(2);
    // A late FAILED on an expired transaction still rejects with no
    // write (OTA-054 semantics kept for FAILED).
    const other = await openTransaction(store, ctx);
    await store.createOrReusePaymentTransaction(
      other.order.orderId, other.client.sessionId,
      new Date(Date.now() + 16 * MIN).toISOString());
    const otherExpired = store.paymentTransactionsFor(other.order.orderId)[0];
    expect(otherExpired.status).toBe("EXPIRED");
    const lateFailed = await ctx.ipn(signedIpn(otherExpired, { status: "FAILED" }));
    expect(lateFailed.status).toBe(400);
    expect(lateFailed.body.code).toBe("PAYMENT_IPN_REJECTED");
    expect(store.paymentTransactionsFor(other.order.orderId)[0].status)
      .toBe("EXPIRED");
    expect(store.paymentTransactionsFor(other.order.orderId)[0].resultAt)
      .toBeNull();
  });

  it("store clock: duplicate after expiry still duplicates, never re-applies", async () => {
    const { client, order, tx } = await openTransaction(store, ctx);
    const body = signedIpn(tx);
    expect((await ctx.ipn(body)).status).toBe(200);
    const afterExpiry = new Date(
      new Date(tx.expiresAt).getTime() + 60 * MIN).toISOString();
    const repeat = await store.applyPaymentIpn({
      paymentTransactionId: tx.paymentTransactionId,
      gatewayTransactionId: body.gatewayTransactionId,
      amountVnd: tx.amountVnd, currency: "VND", status: "PAID",
      nowIso: afterExpiry,
    });
    expect(repeat.outcome).toBe("DUPLICATE");
    const events = await eventsOf(order.orderId, client.sessionId);
    expect(events.filter((e) => e.type === "PAYMENT_TRANSACTION_PAID"))
      .toHaveLength(1);
  });
});

describe("IPN disabled by default (OTA-054 keeps OTA-045)", () => {
  it("404 like an unknown route, even for a valid signed callback", async () => {
    const store = new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } });
    const fake = await start(store, {
      paymentGatewayMode: "fake",
      paymentGatewayIpn: { merchantId: MERCHANT, secret: SECRET },
    });
    const { order, tx } = await openTransaction(store, fake);
    const disabled = await start(store, { paymentGatewayMode: "disabled" });
    const res = await disabled.ipn(signedIpn(tx));
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("NOT_FOUND");
    expect(store.paymentTransactionsFor(order.orderId)[0].status).toBe("OPEN");
  });
});
