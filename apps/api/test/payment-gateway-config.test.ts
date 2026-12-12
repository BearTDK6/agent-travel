/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * OTA-064 (#65): gateway environment config — accepting NEW payments
 * is separate from settling existing ones, and the IPN secret can
 * rotate without stranding in-flight transactions.
 *
 * PAYMENT_GATEWAY_ACCEPT_NEW_PAYMENTS=false (exact value; unset or
 * anything else accepts as before) makes create/reuse answer
 * 503 PAYMENT_NOT_ACCEPTING and write nothing, while IPN, the staff
 * reconciliation query, refund recording and payment-status reads
 * for an already-open transaction keep working. During rotation,
 * PAYMENT_GATEWAY_SECRET_PREVIOUS verifies alongside the current
 * secret (IPN + reconciliation); a short or duplicated previous
 * secret fails fast, and disabled mode still 404s whatever is set.
 * Fake gateway only; all secrets/ids below are fake test values.
 * Helpers mirror payment-ipn/payment-reconciliation tests, extended
 * so one guest client (cookie + CSRF) can talk to several app
 * instances sharing one store — that is how a config change between
 * opening a transaction and its callback is simulated.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import {
  resolvePaymentGatewayAcceptNewPayments,
  resolvePaymentGatewayIpnConfig,
  signPaymentIpn,
  verifyPaymentIpnSignatureAny,
  type PaymentIpnSignedPayload,
} from "../src/payment-gateway.js";
import { InMemoryStore } from "../src/store.js";
import { DEFAULT_SYSTEM_CONFIG } from "@ota/contracts";

const MIN = 60_000;
const MERCHANT = "fake-merchant-064";
const SECRET = "fake-ipn-secret-064-current";
const PREVIOUS_SECRET = "fake-ipn-secret-064-previous";
const STRANGER_SECRET = "fake-ipn-secret-064-stranger";
const LEAD_TOKEN = "fake-support-lead-token-064";
const AGENT_TOKEN = "fake-support-agent-token-064";

const servers: Server[] = [];
let savedStaffEnv: string | undefined;
afterAll(() => {
  servers.forEach((s) => s.close());
  if (savedStaffEnv === undefined) delete process.env.SUPPORT_STAFF;
  else process.env.SUPPORT_STAFF = savedStaffEnv;
});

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
    // callAt reuses this client's session against ANOTHER app
    // instance (same store): the config-change scenario.
    const callAt = async (
      targetBase: string, method: string, path: string, body?: unknown,
      headers: Record<string, string> = {},
    ) => {
      const r = await fetch(`${targetBase}${path}`, {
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
    const call = (
      method: string, path: string, body?: unknown,
      headers: Record<string, string> = {},
    ) => callAt(base, method, path, body, headers);
    return { call, callAt, cookie, sessionId: cookie.split("=")[1].split(".")[0] };
  };
  const support = async (
    method: string, path: string, token?: string, body?: unknown,
    headers: Record<string, string> = {},
  ) => {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null) as any };
  };
  /** Raw gateway-style POST: no cookie, no CSRF token. */
  const ipn = async (body: unknown) => {
    const r = await fetch(`${base}/api/v1/payment-gateway/ipn`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null) as any };
  };
  return { base, newClient, support, ipn };
}

type Ctx = Awaited<ReturnType<typeof start>>;

const futureDate = () =>
  new Date(Date.now() + 14 * 24 * 3600_000).toISOString().slice(0, 10);

/** HELD order via the real HTTP flow (no transaction yet). */
async function heldOrder(store: InMemoryStore, ctx: Ctx) {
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
  }, { "Idempotency-Key": `ota064-${Math.random()}` });
  expect(order.status).toBe(201);
  const record = await store.getOrder(order.body.orderId, client.sessionId);
  expect(record).not.toBeNull();
  record!.status = "HELD";
  record!.holdUntil = new Date(Date.now() + 60 * MIN).toISOString();
  record!.payBy = record!.holdUntil;
  return { client, order: order.body, record: record! };
}

/** HELD order + one OPEN fake transaction, via the real HTTP flow. */
async function openTransaction(store: InMemoryStore, ctx: Ctx) {
  const held = await heldOrder(store, ctx);
  const tx = await held.client.call(
    "POST", `/api/v1/orders/${held.order.orderId}/payment-transactions`, {});
  expect(tx.status).toBe(201);
  return { ...held, tx: tx.body };
}

let gatewayRefSeq = 0;
/** A correctly signed gateway result (IPN or query), with overrides. */
function signedResult(
  tx: { paymentTransactionId: string; amountVnd: number },
  secret: string = SECRET,
  overrides: Partial<PaymentIpnSignedPayload> = {},
) {
  const payload: PaymentIpnSignedPayload = {
    merchantId: MERCHANT,
    paymentTransactionId: tx.paymentTransactionId,
    gatewayTransactionId: `fake-gw-064-${++gatewayRefSeq}`,
    amountVnd: tx.amountVnd,
    currency: "VND",
    status: "PAID",
    ...overrides,
  };
  return { ...payload, signature: signPaymentIpn(payload, secret) };
}

describe("accept-new-payments + previous-secret config (OTA-064)", () => {
  it("only the exact env value \"false\" stops new payments", () => {
    expect(resolvePaymentGatewayAcceptNewPayments(undefined, {})).toBe(true);
    expect(resolvePaymentGatewayAcceptNewPayments(undefined,
      { PAYMENT_GATEWAY_ACCEPT_NEW_PAYMENTS: "false" })).toBe(false);
    for (const value of ["", "true", "TRUE", "FALSE", "0", "no", " false"]) {
      expect(resolvePaymentGatewayAcceptNewPayments(undefined,
        { PAYMENT_GATEWAY_ACCEPT_NEW_PAYMENTS: value })).toBe(true);
    }
    // Injected option (tests) wins over the environment either way.
    expect(resolvePaymentGatewayAcceptNewPayments(false,
      { PAYMENT_GATEWAY_ACCEPT_NEW_PAYMENTS: "true" })).toBe(false);
    expect(resolvePaymentGatewayAcceptNewPayments(true,
      { PAYMENT_GATEWAY_ACCEPT_NEW_PAYMENTS: "false" })).toBe(true);
  });

  it("previous secret resolves from env or injection; absent stays absent", () => {
    expect(resolvePaymentGatewayIpnConfig("fake", undefined, {
      PAYMENT_GATEWAY_MERCHANT_ID: MERCHANT, PAYMENT_GATEWAY_SECRET: SECRET,
    })).toEqual({ merchantId: MERCHANT, secret: SECRET });
    expect(resolvePaymentGatewayIpnConfig("fake", undefined, {
      PAYMENT_GATEWAY_MERCHANT_ID: MERCHANT, PAYMENT_GATEWAY_SECRET: SECRET,
      PAYMENT_GATEWAY_SECRET_PREVIOUS: PREVIOUS_SECRET,
    })).toEqual({
      merchantId: MERCHANT, secret: SECRET, previousSecret: PREVIOUS_SECRET,
    });
    expect(resolvePaymentGatewayIpnConfig("fake",
      { merchantId: MERCHANT, secret: SECRET, previousSecret: PREVIOUS_SECRET }, {}))
      .toEqual({
        merchantId: MERCHANT, secret: SECRET, previousSecret: PREVIOUS_SECRET,
      });
  });

  it("short or duplicated previous secret fails fast, naming no values", () => {
    const short = () => resolvePaymentGatewayIpnConfig("fake", undefined, {
      PAYMENT_GATEWAY_MERCHANT_ID: MERCHANT, PAYMENT_GATEWAY_SECRET: SECRET,
      PAYMENT_GATEWAY_SECRET_PREVIOUS: "short",
    });
    expect(short).toThrow(/PAYMENT_GATEWAY_SECRET_PREVIOUS.*at least 16 characters/);
    expect(short).not.toThrow(/short/);
    expect(() => resolvePaymentGatewayIpnConfig("fake",
      { merchantId: MERCHANT, secret: SECRET, previousSecret: SECRET }, {}))
      .toThrow(/PAYMENT_GATEWAY_SECRET_PREVIOUS must differ/);
  });

  it("disabled mode needs no config, whatever previous value is set", () => {
    expect(resolvePaymentGatewayIpnConfig("disabled", undefined, {
      PAYMENT_GATEWAY_SECRET_PREVIOUS: "short",
    })).toBeNull();
    expect(resolvePaymentGatewayIpnConfig("disabled",
      { merchantId: MERCHANT, secret: SECRET, previousSecret: SECRET }, {}))
      .toBeNull();
  });

  it("verify-any accepts current or previous, rejects strangers/malformed", () => {
    const payload: PaymentIpnSignedPayload = {
      merchantId: MERCHANT,
      paymentTransactionId: "00000000-0000-4000-8000-000000000064",
      gatewayTransactionId: "fake-gw-064-unit",
      amountVnd: 4283000, currency: "VND", status: "PAID",
    };
    const secrets = [SECRET, PREVIOUS_SECRET];
    expect(verifyPaymentIpnSignatureAny(
      payload, signPaymentIpn(payload, SECRET), secrets)).toBe(true);
    expect(verifyPaymentIpnSignatureAny(
      payload, signPaymentIpn(payload, PREVIOUS_SECRET), secrets)).toBe(true);
    expect(verifyPaymentIpnSignatureAny(
      payload, signPaymentIpn(payload, STRANGER_SECRET), secrets)).toBe(false);
    expect(verifyPaymentIpnSignatureAny(payload, "not-hex", secrets)).toBe(false);
    expect(verifyPaymentIpnSignatureAny(
      payload, signPaymentIpn(payload, SECRET), [])).toBe(false);
  });

  describe("createApp startup guards from env", () => {
    const KEYS = ["NODE_ENV", "PAYMENT_GATEWAY_MODE", "SESSION_SECRET",
      "PAYMENT_GATEWAY_MERCHANT_ID", "PAYMENT_GATEWAY_SECRET",
      "PAYMENT_GATEWAY_SECRET_PREVIOUS", "PAYMENT_GATEWAY_ACCEPT_NEW_PAYMENTS",
      "ALLOW_FAKE_FLIGHT_PROVIDER_DEMO"];
    const saved = { ...process.env };
    afterEach(() => {
      for (const k of KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    });

    it("env previous secret short/duplicated refuses to start", () => {
      process.env.PAYMENT_GATEWAY_MODE = "fake";
      process.env.PAYMENT_GATEWAY_MERCHANT_ID = MERCHANT;
      process.env.PAYMENT_GATEWAY_SECRET = SECRET;
      process.env.PAYMENT_GATEWAY_SECRET_PREVIOUS = "short";
      expect(() => createApp(new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } })))
        .toThrow(/PAYMENT_GATEWAY_SECRET_PREVIOUS/);
      process.env.PAYMENT_GATEWAY_SECRET_PREVIOUS = SECRET;
      expect(() => createApp(new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } }))).toThrow(/must differ/);
      process.env.PAYMENT_GATEWAY_SECRET_PREVIOUS = PREVIOUS_SECRET;
      expect(() => createApp(new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } }))).not.toThrow();
    });

    it("fake + production still refused, acceptance flag or not", () => {
      process.env.NODE_ENV = "production";
      process.env.ALLOW_FAKE_FLIGHT_PROVIDER_DEMO = "true"; // OTA-006 demo opt-in
      process.env.PAYMENT_GATEWAY_MODE = "fake";
      process.env.PAYMENT_GATEWAY_ACCEPT_NEW_PAYMENTS = "false";
      process.env.SESSION_SECRET = "fake-session-secret-064-test";
      expect(() => createApp(new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } }))).toThrow(/refused/);
    });
  });
});

describe("acceptance off: new blocked, existing settles (OTA-064)", () => {
  let store: InMemoryStore;
  let accepting: Ctx;
  let paused: Ctx;
  beforeAll(async () => {
    savedStaffEnv = process.env.SUPPORT_STAFF;
    process.env.SUPPORT_STAFF =
      `lead1:support_lead:${LEAD_TOKEN},agent1:support:${AGENT_TOKEN}`;
    store = new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } });
    accepting = await start(store, {
      paymentGatewayMode: "fake",
      paymentGatewayIpn: { merchantId: MERCHANT, secret: SECRET },
    });
    // Same store, same gateway — only acceptance flipped off, as a
    // restart with PAYMENT_GATEWAY_ACCEPT_NEW_PAYMENTS=false would.
    paused = await start(store, {
      paymentGatewayMode: "fake",
      paymentGatewayIpn: { merchantId: MERCHANT, secret: SECRET },
      paymentGatewayAcceptNewPayments: false,
    });
  });

  const payPath = (orderId: string) =>
    `/api/v1/orders/${orderId}/payment-transactions`;
  const claim = async (ctx: Ctx, orderId: string) => {
    const res = await ctx.support(
      "POST", `/api/v1/support/orders/${orderId}/claim`, AGENT_TOKEN, {});
    expect(res.status).toBe(200);
  };

  it("create/reuse -> 503 PAYMENT_NOT_ACCEPTING, nothing written or handed out", async () => {
    // Order with an OPEN transaction opened before the pause: the
    // reuse path is blocked too, and the transaction is untouched.
    const opened = await openTransaction(store, accepting);
    const reuse = await opened.client.callAt(
      paused.base, "POST", payPath(opened.order.orderId), {});
    expect(reuse.status).toBe(503);
    expect(reuse.body.code).toBe("PAYMENT_NOT_ACCEPTING");
    expect(reuse.body.retryable).toBe(true);
    expect(reuse.body.paymentTransactionId).toBeUndefined();
    expect(reuse.body.redirectUrl).toBeUndefined();
    const rows = store.paymentTransactionsFor(opened.order.orderId);
    expect(rows).toHaveLength(1);
    expect(rows[0].paymentTransactionId).toBe(opened.tx.paymentTransactionId);
    expect(rows[0].status).toBe("OPEN");

    // Order without any transaction: still 503, still nothing created.
    const held = await heldOrder(store, accepting);
    const create = await held.client.callAt(
      paused.base, "POST", payPath(held.order.orderId), {});
    expect(create.status).toBe(503);
    expect(create.body.code).toBe("PAYMENT_NOT_ACCEPTING");
    expect(store.paymentTransactionsFor(held.order.orderId)).toEqual([]);
  });

  it("IPN PAID for a pre-pause transaction still applies; duplicate acks", async () => {
    const opened = await openTransaction(store, accepting);
    // Status read also keeps working while paused.
    const statusBefore = await opened.client.callAt(
      paused.base, "GET", `/api/v1/orders/${opened.order.orderId}/payment-status`);
    expect(statusBefore.status).toBe(200);
    expect(statusBefore.body.status).toBe("OPEN");

    const body = signedResult(opened.tx);
    const res = await paused.ipn(body);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      received: true,
      paymentTransactionId: opened.tx.paymentTransactionId,
      status: "PAID",
      duplicate: false,
    });
    const repeat = await paused.ipn(body);
    expect(repeat.status).toBe(200);
    expect(repeat.body.duplicate).toBe(true);
    expect(store.paymentTransactionsFor(opened.order.orderId)[0].status)
      .toBe("PAID");

    const statusAfter = await opened.client.callAt(
      paused.base, "GET", `/api/v1/orders/${opened.order.orderId}/payment-status`);
    expect(statusAfter.status).toBe(200);
    expect(statusAfter.body.status).toBe("PAID");
  });

  it("reconciliation query + refund recording still settle while paused", async () => {
    const opened = await openTransaction(store, accepting);
    await claim(paused, opened.order.orderId);
    const res = await paused.support(
      "POST",
      `/api/v1/support/orders/${opened.order.orderId}/payment-reconciliation`,
      AGENT_TOKEN, signedResult(opened.tx));
    expect(res.status).toBe(200);
    expect(res.body.received).toBe(true);
    expect(res.body.status).toBe("PAID");
    expect(res.body.duplicate).toBe(false);

    // Recording a refund for that existing transaction is not a new
    // payment, so the pause does not block it either.
    const refund = await paused.support(
      "POST", `/api/v1/support/orders/${opened.order.orderId}/payment-refunds`,
      AGENT_TOKEN, {
        paymentTransactionId: opened.tx.paymentTransactionId,
        amountVnd: 100_000,
        reason: "CUSTOMER_REQUEST",
        evidenceRef: "fake-evidence-064",
      }, { "Idempotency-Key": `ota064-refund-${Math.random()}` });
    expect(refund.status).toBe(201);
    expect(refund.body.recordedOnly).toBe(true);
    expect(refund.body.refundedTotalVnd).toBe(100_000);
  });

  it("env PAYMENT_GATEWAY_ACCEPT_NEW_PAYMENTS=false pauses; unset accepts", async () => {
    const KEYS = ["PAYMENT_GATEWAY_MODE", "PAYMENT_GATEWAY_MERCHANT_ID",
      "PAYMENT_GATEWAY_SECRET", "PAYMENT_GATEWAY_SECRET_PREVIOUS",
      "PAYMENT_GATEWAY_ACCEPT_NEW_PAYMENTS"];
    const saved = { ...process.env };
    try {
      process.env.PAYMENT_GATEWAY_MODE = "fake";
      process.env.PAYMENT_GATEWAY_MERCHANT_ID = MERCHANT;
      process.env.PAYMENT_GATEWAY_SECRET = SECRET;
      delete process.env.PAYMENT_GATEWAY_SECRET_PREVIOUS;
      process.env.PAYMENT_GATEWAY_ACCEPT_NEW_PAYMENTS = "false";
      const envPaused = await start(store);
      const held = await heldOrder(store, envPaused);
      const blocked = await held.client.call(
        "POST", payPath(held.order.orderId), {});
      expect(blocked.status).toBe(503);
      expect(blocked.body.code).toBe("PAYMENT_NOT_ACCEPTING");
      expect(store.paymentTransactionsFor(held.order.orderId)).toEqual([]);

      delete process.env.PAYMENT_GATEWAY_ACCEPT_NEW_PAYMENTS;
      const envAccepting = await start(store);
      const created = await held.client.callAt(
        envAccepting.base, "POST", payPath(held.order.orderId), {});
      expect(created.status).toBe(201);
      expect(created.body.reused).toBe(false);
    } finally {
      for (const k of KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });
});

describe("secret rotation window (OTA-064)", () => {
  let store: InMemoryStore;
  let rotating: Ctx;
  beforeAll(async () => {
    if (savedStaffEnv === undefined) savedStaffEnv = process.env.SUPPORT_STAFF;
    process.env.SUPPORT_STAFF =
      `lead1:support_lead:${LEAD_TOKEN},agent1:support:${AGENT_TOKEN}`;
    store = new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } });
    rotating = await start(store, {
      paymentGatewayMode: "fake",
      paymentGatewayIpn: {
        merchantId: MERCHANT, secret: SECRET, previousSecret: PREVIOUS_SECRET,
      },
    });
  });

  it("IPN signed with previous or current secret applies; stranger 400s", async () => {
    const byPrevious = await openTransaction(store, rotating);
    const resPrev = await rotating.ipn(signedResult(byPrevious.tx, PREVIOUS_SECRET));
    expect(resPrev.status).toBe(200);
    expect(resPrev.body.duplicate).toBe(false);
    // The ack never says which secret matched.
    expect(JSON.stringify(resPrev.body)).not.toMatch(/previous|secret/i);
    expect(store.paymentTransactionsFor(byPrevious.order.orderId)[0].status)
      .toBe("PAID");

    const byCurrent = await openTransaction(store, rotating);
    const resCurr = await rotating.ipn(signedResult(byCurrent.tx, SECRET));
    expect(resCurr.status).toBe(200);
    expect(store.paymentTransactionsFor(byCurrent.order.orderId)[0].status)
      .toBe("PAID");

    const byStranger = await openTransaction(store, rotating);
    const resBad = await rotating.ipn(signedResult(byStranger.tx, STRANGER_SECRET));
    expect(resBad.status).toBe(400);
    expect(resBad.body.code).toBe("PAYMENT_IPN_REJECTED");
    expect(JSON.stringify(resBad.body)).not.toMatch(/previous|secret/i);
    expect(store.paymentTransactionsFor(byStranger.order.orderId)[0].status)
      .toBe("OPEN");
  });

  it("reconciliation signed with previous secret applies; stranger 400s", async () => {
    const byPrevious = await openTransaction(store, rotating);
    const claimRes = await rotating.support(
      "POST", `/api/v1/support/orders/${byPrevious.order.orderId}/claim`,
      AGENT_TOKEN, {});
    expect(claimRes.status).toBe(200);
    const res = await rotating.support(
      "POST",
      `/api/v1/support/orders/${byPrevious.order.orderId}/payment-reconciliation`,
      AGENT_TOKEN, signedResult(byPrevious.tx, PREVIOUS_SECRET));
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("PAID");
    expect(JSON.stringify(res.body)).not.toMatch(/previous|secret/i);

    const byStranger = await openTransaction(store, rotating);
    await rotating.support(
      "POST", `/api/v1/support/orders/${byStranger.order.orderId}/claim`,
      AGENT_TOKEN, {});
    const bad = await rotating.support(
      "POST",
      `/api/v1/support/orders/${byStranger.order.orderId}/payment-reconciliation`,
      AGENT_TOKEN, signedResult(byStranger.tx, STRANGER_SECRET));
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe("PAYMENT_RECONCILIATION_REJECTED");
    expect(store.paymentTransactionsFor(byStranger.order.orderId)[0].status)
      .toBe("OPEN");
  });

  it("disabled mode still 404s IPN/create, previous secret or not", async () => {
    const disabled = await start(store, {
      paymentGatewayMode: "disabled",
      paymentGatewayIpn: {
        merchantId: MERCHANT, secret: SECRET, previousSecret: PREVIOUS_SECRET,
      },
      paymentGatewayAcceptNewPayments: false,
    });
    const opened = await openTransaction(store, rotating);
    const ipnRes = await disabled.ipn(signedResult(opened.tx, PREVIOUS_SECRET));
    expect(ipnRes.status).toBe(404);
    expect(ipnRes.body.code).toBe("NOT_FOUND");
    // Disabled wins over the acceptance pause: 404, never 503.
    const create = await opened.client.callAt(
      disabled.base, "POST",
      `/api/v1/orders/${opened.order.orderId}/payment-transactions`, {});
    expect(create.status).toBe(404);
    expect(create.body.code).toBe("NOT_FOUND");
    expect(store.paymentTransactionsFor(opened.order.orderId)[0].status)
      .toBe("OPEN");
  });
});
