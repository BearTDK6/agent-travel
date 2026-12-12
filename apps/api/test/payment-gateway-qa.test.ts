/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * OTA-061 (#62): QA matrix for the fake payment gateway.
 *
 * Simulates IPN arriving early (before the browser return), late
 * (after expiry), lost (recovered by signed query), repeated /
 * concurrent / conflicting, and with a wrong amount — plus gateway
 * reference reuse and excess-money classification. Acceptance: exactly
 * one valid transaction is recorded per payment, and every excess or
 * invalid report is classified (duplicate / conflict / LATE_PAID /
 * generic rejection / refund cap) instead of recording a second valid
 * transaction. Fake gateway only: no real money moves, no real gateway
 * is called. All secrets/ids below are fake test values.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import {
  signPaymentIpn,
  type PaymentIpnSignedPayload,
} from "../src/payment-gateway.js";
import { InMemoryStore } from "../src/store.js";
import { DEFAULT_SYSTEM_CONFIG } from "@ota/contracts";

const MIN = 60_000;
const MERCHANT = "fake-merchant-061";
const SECRET = "fake-ipn-secret-061-test-only";
const LEAD_TOKEN = "fake-lead-token-061-test-only";
const AGENT_TOKEN = "fake-agent-token-061-test-only";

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
    return { call, sessionId: cookie.split("=")[1].split(".")[0] };
  };
  const support = async (
    method: string, path: string, token: string, body?: unknown,
    headers: Record<string, string> = {},
  ) => {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`, ...headers,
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
  }, { "Idempotency-Key": `ota061-${Math.random()}` });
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
function signedResult(
  tx: { paymentTransactionId: string; amountVnd: number },
  overrides: Partial<PaymentIpnSignedPayload> = {},
  secret: string = SECRET,
) {
  const payload: PaymentIpnSignedPayload = {
    merchantId: MERCHANT,
    paymentTransactionId: tx.paymentTransactionId,
    gatewayTransactionId: `fake-gw-061-${++gatewayRefSeq}`,
    amountVnd: tx.amountVnd,
    currency: "VND",
    status: "PAID",
    ...overrides,
  };
  return { ...payload, signature: signPaymentIpn(payload, secret) };
}

describe("OTA-061 fake-gateway QA matrix (#62)", () => {
  let store: InMemoryStore;
  let ctx: Awaited<ReturnType<typeof start>>;
  beforeAll(async () => {
    savedStaffEnv = process.env.SUPPORT_STAFF;
    process.env.SUPPORT_STAFF =
      `lead1:support_lead:${LEAD_TOKEN},agent1:support:${AGENT_TOKEN}`;
    store = new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } });
    ctx = await start(store, {
      paymentGatewayMode: "fake",
      paymentGatewayIpn: { merchantId: MERCHANT, secret: SECRET },
    });
  });

  /** Result events only (excludes PAYMENT_TRANSACTION_CREATED). */
  const paymentEvents = async (orderId: string, sessionId: string) =>
    (await store.listOrderEvents(orderId, sessionId))
      .filter((e) => [
        "PAYMENT_TRANSACTION_PAID", "PAYMENT_TRANSACTION_FAILED",
        "PAYMENT_LATE_PAID", "PAYMENT_REFUND_RECORDED",
      ].includes(e.type));
  const stored = (orderId: string) => store.paymentTransactionsFor(orderId);

  it("early IPN (before browser return): one PAID, return changes nothing, excess reports classified", async () => {
    const { client, order, record, tx } = await openTransaction(store, ctx);
    const paid = signedResult(tx);
    const first = await ctx.ipn(paid);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ status: "PAID", duplicate: false });
    expect(record.status).toBe("HELD"); // IPN never tickets / moves the order

    // Browser return afterwards (even claiming PAID) is not trusted.
    const ret = await fetch(
      `${ctx.base}/api/v1/payment-gateway/return?status=PAID` +
      `&paymentTransactionId=${tx.paymentTransactionId}`);
    expect(ret.status).toBe(404);

    // Repeat = duplicate; a second PAID under a new gateway ref and a
    // FAILED after PAID are excess/conflict, never a second recording.
    expect((await ctx.ipn(paid)).body).toMatchObject({ duplicate: true });
    const excess = await ctx.ipn(signedResult(tx));
    expect(excess.status).toBe(409);
    expect(excess.body.code).toBe("PAYMENT_IPN_CONFLICT");
    const flip = await ctx.ipn(signedResult(tx, {
      status: "FAILED", gatewayTransactionId: paid.gatewayTransactionId,
    }));
    expect(flip.status).toBe(409);

    expect(stored(order.orderId)).toHaveLength(1);
    expect(stored(order.orderId)[0]).toMatchObject({
      status: "PAID", gatewayTransactionId: paid.gatewayTransactionId,
      amountVnd: tx.amountVnd,
    });
    const events = await paymentEvents(order.orderId, client.sessionId);
    expect(events.map((e) => e.type)).toEqual(["PAYMENT_TRANSACTION_PAID"]);
    expect(JSON.stringify(events)).not.toContain(SECRET);
  });

  it("wrong amount / currency / signature / merchant: same generic rejection, nothing written, then correct IPN applies once", async () => {
    const { client, order, tx } = await openTransaction(store, ctx);
    const cases = [
      signedResult(tx, { amountVnd: tx.amountVnd + 1 }), // overpaid report
      signedResult(tx, { amountVnd: tx.amountVnd - 1 }), // underpaid report
      signedResult(tx, { currency: "USD" }),
      signedResult(tx, {}, "wrong-fake-secret-061-test"),
      signedResult(tx, { merchantId: "fake-merchant-other" }),
      signedResult({ ...tx, paymentTransactionId: crypto.randomUUID() }),
    ];
    const bodies: unknown[] = [];
    for (const body of cases) {
      const res = await ctx.ipn(body);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("PAYMENT_IPN_REJECTED");
      bodies.push(res.body);
    }
    // Indistinguishable code/message: no oracle for existence or amount.
    for (const body of bodies as any[]) {
      expect(body.message).toBe((bodies[0] as any).message);
      expect(JSON.stringify(body)).not.toContain(tx.paymentTransactionId);
      expect(JSON.stringify(body)).not.toContain(String(tx.amountVnd));
    }
    expect(stored(order.orderId)[0]).toMatchObject({
      status: "OPEN", gatewayTransactionId: null, resultAt: null,
    });
    expect(await paymentEvents(order.orderId, client.sessionId)).toHaveLength(0);

    const paid = signedResult(tx);
    expect((await ctx.ipn(paid)).body).toMatchObject({ duplicate: false });
    expect(stored(order.orderId).filter((t) => t.status === "PAID")).toHaveLength(1);
  });

  it("lost IPN: stays OPEN until signed query records it once; late IPN after query duplicates, FAILED conflicts", async () => {
    const { client, order, tx } = await openTransaction(store, ctx);
    // No IPN arrives: nothing is assumed paid.
    expect(stored(order.orderId)[0].status).toBe("OPEN");
    const status = await client.call(
      "GET", `/api/v1/orders/${order.orderId}/payment-status`);
    expect(status.status).toBe(200);
    expect(JSON.stringify(status.body)).not.toContain("PAID");

    const claim = await ctx.support(
      "POST", `/api/v1/support/orders/${order.orderId}/claim`, AGENT_TOKEN, {});
    expect(claim.status).toBe(200);
    const query = signedResult(tx);
    const reconciled = await ctx.support(
      "POST", `/api/v1/support/orders/${order.orderId}/payment-reconciliation`,
      AGENT_TOKEN, query);
    expect(reconciled.status).toBe(200);
    expect(reconciled.body).toMatchObject({ status: "PAID", duplicate: false });

    // The "lost" IPN finally shows up: same result + ref = duplicate.
    expect((await ctx.ipn(query)).body).toMatchObject({ duplicate: true });
    const conflict = await ctx.ipn(signedResult(tx, {
      status: "FAILED", gatewayTransactionId: query.gatewayTransactionId,
    }));
    expect(conflict.status).toBe(409);
    const events = await paymentEvents(order.orderId, client.sessionId);
    expect(events.map((e) => e.type)).toEqual(["PAYMENT_TRANSACTION_PAID"]);
    expect(events[0].payload).toMatchObject({ source: "QUERY" });
  });

  it("concurrent repeated IPN: exactly one applies, the rest duplicate", async () => {
    const { client, order, tx } = await openTransaction(store, ctx);
    const paid = signedResult(tx);
    const results = await Promise.all(
      Array.from({ length: 10 }, () => ctx.ipn(paid)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(results.filter((r) => r.body.duplicate === false)).toHaveLength(1);
    expect(results.filter((r) => r.body.duplicate === true)).toHaveLength(9);
    expect(stored(order.orderId).filter((t) => t.status === "PAID")).toHaveLength(1);
    expect(await paymentEvents(order.orderId, client.sessionId)).toHaveLength(1);
  });

  it("late IPN: FAILED after expiry rejected unwritten; PAID after expiry classified LATE_PAID + support case, excess refund capped", async () => {
    const opened = await openTransaction(store, ctx);
    const { client, order, record } = opened;
    // Sweep the OPEN transaction to EXPIRED with a future store clock.
    const replaced = await store.createOrReusePaymentTransaction(
      order.orderId, client.sessionId,
      new Date(Date.now() + 16 * MIN).toISOString());
    expect(replaced.reused).toBe(false);
    const expired = stored(order.orderId)[0];
    expect(expired.status).toBe("EXPIRED");

    const lateFailed = await ctx.ipn(signedResult(expired, { status: "FAILED" }));
    expect(lateFailed.status).toBe(400);
    expect(stored(order.orderId)[0]).toMatchObject({
      status: "EXPIRED", gatewayTransactionId: null, resultAt: null,
    });

    const latePaid = signedResult(expired);
    const res = await ctx.ipn(latePaid);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "PAID", duplicate: false });
    expect(stored(order.orderId)[0].status).toBe("LATE_PAID");
    expect(record.status).toBe("HELD"); // classified for support, not ticketed
    expect(record.supportEscalatedAt).not.toBeNull();
    expect((await store.getSupportCase(order.orderId))!.assignee).toBeNull();

    // Repeat duplicates; a second late PAID under a new ref conflicts.
    expect((await ctx.ipn(latePaid)).body).toMatchObject({ duplicate: true });
    expect((await ctx.ipn(signedResult(expired))).status).toBe(409);
    const events = await paymentEvents(order.orderId, client.sessionId);
    expect(events.filter((e) => e.type === "PAYMENT_LATE_PAID")).toHaveLength(1);

    // Excess money out is capped at the amount actually recorded.
    const claim = await ctx.support(
      "POST", `/api/v1/support/orders/${order.orderId}/claim`, AGENT_TOKEN, {});
    expect(claim.status).toBe(200);
    const overRefund = await ctx.support(
      "POST", `/api/v1/support/orders/${order.orderId}/payment-refunds`,
      AGENT_TOKEN,
      {
        paymentTransactionId: expired.paymentTransactionId,
        amountVnd: expired.amountVnd + 1,
        reason: "LATE_PAYMENT", evidenceRef: "EV-061-001",
      },
      { "Idempotency-Key": "refund-061-over" });
    expect(overRefund.status).toBe(422);
    expect(store.paymentRefundsFor(order.orderId)).toHaveLength(0);
    const fullRefund = await ctx.support(
      "POST", `/api/v1/support/orders/${order.orderId}/payment-refunds`,
      AGENT_TOKEN,
      {
        paymentTransactionId: expired.paymentTransactionId,
        amountVnd: expired.amountVnd,
        reason: "LATE_PAYMENT", evidenceRef: "EV-061-002",
      },
      { "Idempotency-Key": "refund-061-full" });
    expect(fullRefund.status).toBe(201);
    expect(fullRefund.body).toMatchObject({
      transactionStatus: "REFUNDED", refundedTotalVnd: expired.amountVnd,
      recordedOnly: true,
    });
  });

  it("gateway reference reuse across orders is rejected; second order still records its own payment once", async () => {
    const first = await openTransaction(store, ctx);
    const second = await openTransaction(store, ctx);
    const paid = signedResult(first.tx);
    expect((await ctx.ipn(paid)).body).toMatchObject({ duplicate: false });

    const reuse = await ctx.ipn(signedResult(second.tx, {
      gatewayTransactionId: paid.gatewayTransactionId,
    }));
    expect(reuse.status).toBe(400);
    expect(reuse.body.code).toBe("PAYMENT_IPN_REJECTED");
    expect(stored(second.order.orderId)[0].status).toBe("OPEN");

    expect((await ctx.ipn(signedResult(second.tx))).body)
      .toMatchObject({ duplicate: false });
    expect(stored(first.order.orderId).filter((t) => t.status === "PAID"))
      .toHaveLength(1);
    expect(stored(second.order.orderId).filter((t) => t.status === "PAID"))
      .toHaveLength(1);
  });

  it("FAILED then retry: new transaction is the single PAID one; old transaction never flips", async () => {
    const { client, order, tx } = await openTransaction(store, ctx);
    const failed = signedResult(tx, { status: "FAILED" });
    expect((await ctx.ipn(failed)).body).toMatchObject({
      status: "FAILED", duplicate: false,
    });
    expect((await ctx.ipn(failed)).body).toMatchObject({ duplicate: true });
    expect((await ctx.ipn(signedResult(tx))).status).toBe(409);

    const retry = await client.call(
      "POST", `/api/v1/orders/${order.orderId}/payment-transactions`, {});
    expect(retry.status).toBe(201);
    expect(retry.body.paymentTransactionId).not.toBe(tx.paymentTransactionId);
    expect((await ctx.ipn(signedResult(retry.body))).body)
      .toMatchObject({ status: "PAID", duplicate: false });

    const rows = stored(order.orderId);
    expect(rows).toHaveLength(2);
    expect(rows.filter((t) => t.status === "PAID")).toHaveLength(1);
    expect(rows.filter((t) => t.status === "FAILED")).toHaveLength(1);
    const events = await paymentEvents(order.orderId, client.sessionId);
    expect(events.map((e) => e.type).sort()).toEqual([
      "PAYMENT_TRANSACTION_FAILED", "PAYMENT_TRANSACTION_PAID",
    ]);
  });

  it("gateway disabled by default: even a correctly signed IPN is 404 and writes nothing", async () => {
    const disabled = await start(new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } }));
    const res = await disabled.ipn(signedResult({
      paymentTransactionId: crypto.randomUUID(), amountVnd: 4283000,
    }));
    expect(res.status).toBe(404);
  });
});
