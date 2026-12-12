/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * OTA-055 (#56): payment reconciliation, late payment, refund records.
 *
 * Lost IPN: staff submit the signed gateway-query result (canonical
 * v1 HMAC, same as OTA-054) and it applies exactly once with source
 * QUERY. A verified PAID after expiry becomes LATE_PAID + unassigned
 * support case (via query or late IPN), never ticketing. The browser
 * return URL changes nothing. Refunds are evidence-backed recordings
 * only (no money moves): PAID/LATE_PAID only, cumulative cap,
 * Idempotency-Key replay/conflict, REFUNDED at 100%.
 * Fake gateway only; all secrets/ids below are fake test values.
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
const MERCHANT = "fake-merchant-055";
const SECRET = "fake-ipn-secret-055-test-only";
const LEAD_TOKEN = "lead-token-055-test-only";
const AGENT1_TOKEN = "agent1-token-055-test-only";
const AGENT2_TOKEN = "agent2-token-055-test-only";
const STAFF_ENV =
  `lead1:support_lead:${LEAD_TOKEN},agent1:support:${AGENT1_TOKEN},` +
  `agent2:support:${AGENT2_TOKEN}`;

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
    return { call, cookie, sessionId: cookie.split("=")[1].split(".")[0] };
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
  }, { "Idempotency-Key": `ota055-${Math.random()}` });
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
/** A correctly signed gateway result (IPN or query), with overrides. */
function signedResult(
  tx: { paymentTransactionId: string; amountVnd: number },
  overrides: Partial<PaymentIpnSignedPayload> = {},
  secret: string = SECRET,
) {
  const payload: PaymentIpnSignedPayload = {
    merchantId: MERCHANT,
    paymentTransactionId: tx.paymentTransactionId,
    gatewayTransactionId: `fake-gw-055-${++gatewayRefSeq}`,
    amountVnd: tx.amountVnd,
    currency: "VND",
    status: "PAID",
    ...overrides,
  };
  return { ...payload, signature: signPaymentIpn(payload, secret) };
}

describe("OTA-055 payment reconciliation / late payment / refunds (#56)", () => {
  let store: InMemoryStore;
  let ctx: Awaited<ReturnType<typeof start>>;
  beforeAll(async () => {
    savedStaffEnv = process.env.SUPPORT_STAFF;
    process.env.SUPPORT_STAFF = STAFF_ENV;
    store = new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } });
    ctx = await start(store, {
      paymentGatewayMode: "fake",
      paymentGatewayIpn: { merchantId: MERCHANT, secret: SECRET },
    });
  });

  const eventsOf = (orderId: string, sessionId: string) =>
    store.listOrderEvents(orderId, sessionId);
  const reconcilePath = (orderId: string) =>
    `/api/v1/support/orders/${orderId}/payment-reconciliation`;
  const refundsPath = (orderId: string) =>
    `/api/v1/support/orders/${orderId}/payment-refunds`;
  const claim = async (orderId: string, token: string) => {
    const res = await ctx.support(
      "POST", `/api/v1/support/orders/${orderId}/claim`, token, {});
    expect(res.status).toBe(200);
    return res;
  };
  /** Sweep the OPEN transaction to EXPIRED (future store clock). */
  const expireOpen = async (
    opened: Awaited<ReturnType<typeof openTransaction>>,
  ) => {
    const replaced = await store.createOrReusePaymentTransaction(
      opened.order.orderId, opened.client.sessionId,
      new Date(Date.now() + 16 * MIN).toISOString());
    expect(replaced.reused).toBe(false);
    const rows = store.paymentTransactionsFor(opened.order.orderId);
    expect(rows[0].status).toBe("EXPIRED");
    return rows[0];
  };

  it("lost IPN: signed query PAID applies once (source QUERY), repeat duplicates, FAILED conflicts", async () => {
    const { client, order, record, tx } = await openTransaction(store, ctx);
    await claim(order.orderId, AGENT1_TOKEN);
    const body = signedResult(tx);
    const res = await ctx.support(
      "POST", reconcilePath(order.orderId), AGENT1_TOKEN, body);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      received: true,
      orderId: order.orderId,
      paymentTransactionId: tx.paymentTransactionId,
      status: "PAID",
      duplicate: false,
    });
    const stored = store.paymentTransactionsFor(order.orderId)[0];
    expect(stored.status).toBe("PAID");
    expect(stored.gatewayTransactionId).toBe(body.gatewayTransactionId);
    expect(stored.resultAt).not.toBeNull();
    expect(record.status).toBe("HELD"); // recorded only, no ticketing
    const events = await eventsOf(order.orderId, client.sessionId);
    const paid = events.filter((e) => e.type === "PAYMENT_TRANSACTION_PAID");
    expect(paid).toHaveLength(1);
    expect(paid[0].payload).toMatchObject({
      paymentTransactionId: tx.paymentTransactionId,
      gatewayTransactionId: body.gatewayTransactionId,
      amountVnd: tx.amountVnd, currency: "VND", status: "PAID",
      source: "QUERY",
    });
    expect(JSON.stringify(paid[0].payload)).not.toContain(body.signature);
    // Support audit carries the action, no signature/secret.
    const audit = store.supportAuditLog().filter(
      (e) => e.action === "PAYMENT_RECONCILIATION" && e.orderId === order.orderId);
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0].detail)).not.toContain(SECRET);

    const repeat = await ctx.support(
      "POST", reconcilePath(order.orderId), AGENT1_TOKEN, body);
    expect(repeat.status).toBe(200);
    expect(repeat.body.duplicate).toBe(true);

    const conflict = await ctx.support(
      "POST", reconcilePath(order.orderId), AGENT1_TOKEN,
      signedResult(tx, {
        status: "FAILED", gatewayTransactionId: body.gatewayTransactionId,
      }));
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("PAYMENT_RECONCILIATION_CONFLICT");
    expect(store.paymentTransactionsFor(order.orderId)[0].status).toBe("PAID");
    expect((await eventsOf(order.orderId, client.sessionId))
      .filter((e) => e.type === "PAYMENT_TRANSACTION_PAID")).toHaveLength(1);
  });

  it("signed query FAILED applies for the lead on an unassigned case", async () => {
    const { client, order, tx } = await openTransaction(store, ctx);
    const body = signedResult(tx, { status: "FAILED" });
    const res = await ctx.support(
      "POST", reconcilePath(order.orderId), LEAD_TOKEN, body);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "FAILED", duplicate: false });
    expect(store.paymentTransactionsFor(order.orderId)[0].status).toBe("FAILED");
    const events = await eventsOf(order.orderId, client.sessionId);
    const failed = events.filter((e) => e.type === "PAYMENT_TRANSACTION_FAILED");
    expect(failed).toHaveLength(1);
    expect(failed[0].payload).toMatchObject({ status: "FAILED", source: "QUERY" });
    const repeat = await ctx.support(
      "POST", reconcilePath(order.orderId), LEAD_TOKEN, body);
    expect(repeat.body.duplicate).toBe(true);
  });

  it("every reconciliation rejection is the same generic 400 and writes nothing", async () => {
    const { client, order, tx } = await openTransaction(store, ctx);
    const other = await openTransaction(store, ctx);
    const good = signedResult(tx);
    const cases: unknown[] = [
      signedResult(tx, {}, "attacker-fake-secret-055"), // wrong secret
      { ...good, amountVnd: tx.amountVnd - 1000 }, // tampered after signing
      signedResult(tx, { merchantId: "fake-merchant-other" }),
      signedResult(tx, { amountVnd: tx.amountVnd + 1000 }),
      signedResult(tx, { currency: "USD" }),
      // Unknown transaction, correctly signed.
      signedResult({
        paymentTransactionId: "00000000-0000-4000-8000-000000000055",
        amountVnd: tx.amountVnd,
      }),
      // A real transaction, but of ANOTHER order (existence not leaked).
      signedResult(other.tx),
      { ...good, signature: undefined },
      { merchantId: MERCHANT },
      { ...good, status: "SUCCESS" },
      ["not", "an", "object"],
    ];
    const bodies: any[] = [];
    for (const body of cases) {
      const res = await ctx.support(
        "POST", reconcilePath(order.orderId), LEAD_TOKEN, body);
      expect(res.status).toBe(400);
      bodies.push(res.body);
    }
    for (const body of bodies) {
      expect(body.code).toBe("PAYMENT_RECONCILIATION_REJECTED");
      expect(body.message).toBe(bodies[0].message);
      expect(JSON.stringify(body)).not.toContain(tx.paymentTransactionId);
      expect(JSON.stringify(body)).not.toContain(String(tx.amountVnd));
    }
    expect(store.paymentTransactionsFor(order.orderId)[0].status).toBe("OPEN");
    expect(store.paymentTransactionsFor(order.orderId)[0].resultAt).toBeNull();
    expect(store.paymentTransactionsFor(other.order.orderId)[0].status).toBe("OPEN");
    const events = await eventsOf(order.orderId, client.sessionId);
    expect(events.filter((e) => e.type.startsWith("PAYMENT_") &&
      e.type !== "PAYMENT_TRANSACTION_CREATED")).toHaveLength(0);
    // The genuine result still applies afterwards.
    const ok = await ctx.support(
      "POST", reconcilePath(order.orderId), LEAD_TOKEN, good);
    expect(ok.status).toBe(200);
    expect(store.paymentTransactionsFor(order.orderId)[0].status).toBe("PAID");
  });

  it("reconciliation scope: non-assignee 403 + DENIED audit, no token 401, unknown order 404", async () => {
    const { order, tx } = await openTransaction(store, ctx);
    await claim(order.orderId, AGENT1_TOKEN);
    const body = signedResult(tx);
    const denied = await ctx.support(
      "POST", reconcilePath(order.orderId), AGENT2_TOKEN, body);
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe("SUPPORT_FORBIDDEN");
    const deniedAudit = store.supportAuditLog().filter(
      (e) => e.action === "DENIED" && e.orderId === order.orderId &&
        e.detail.attempted === "PAYMENT_RECONCILIATION");
    expect(deniedAudit).toHaveLength(1);
    expect(store.paymentTransactionsFor(order.orderId)[0].status).toBe("OPEN");

    expect((await ctx.support("POST", reconcilePath(order.orderId), undefined, body))
      .status).toBe(401);
    const unknownOrder = await ctx.support(
      "POST",
      reconcilePath("00000000-0000-4000-8000-000000000055"),
      LEAD_TOKEN, body);
    expect(unknownOrder.status).toBe(404);
    expect(store.paymentTransactionsFor(order.orderId)[0].status).toBe("OPEN");
  });

  it("a gateway reference already recorded elsewhere cannot be reused via query", async () => {
    const first = await openTransaction(store, ctx);
    const paid = signedResult(first.tx);
    expect((await ctx.ipn(paid)).status).toBe(200);
    const second = await openTransaction(store, ctx);
    const reuse = await ctx.support(
      "POST", reconcilePath(second.order.orderId), LEAD_TOKEN,
      signedResult(second.tx, { gatewayTransactionId: paid.gatewayTransactionId }));
    expect(reuse.status).toBe(400);
    expect(reuse.body.code).toBe("PAYMENT_RECONCILIATION_REJECTED");
    expect(store.paymentTransactionsFor(second.order.orderId)[0].status).toBe("OPEN");
  });

  it("late PAID via query on EXPIRED: LATE_PAID + unassigned case, repeat duplicates, FAILED conflicts", async () => {
    const opened = await openTransaction(store, ctx);
    const { client, order, record } = opened;
    const expiredTx = await expireOpen(opened);
    const body = signedResult(expiredTx);
    const res = await ctx.support(
      "POST", reconcilePath(order.orderId), LEAD_TOKEN, body);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "LATE_PAID", duplicate: false });
    const stored = store.paymentTransactionsFor(order.orderId)[0];
    expect(stored.status).toBe("LATE_PAID");
    expect(stored.gatewayTransactionId).toBe(body.gatewayTransactionId);
    expect(stored.resultAt).not.toBeNull();
    // Order untouched, handed to support unassigned.
    expect(record.status).toBe("HELD");
    expect(record.supportEscalatedAt).not.toBeNull();
    const supportCase = await store.getSupportCase(order.orderId);
    expect(supportCase).not.toBeNull();
    expect(supportCase!.assignee).toBeNull();
    const events = await eventsOf(order.orderId, client.sessionId);
    const late = events.filter((e) => e.type === "PAYMENT_LATE_PAID");
    expect(late).toHaveLength(1);
    expect(late[0].payload).toMatchObject({
      paymentTransactionId: expiredTx.paymentTransactionId,
      gatewayTransactionId: body.gatewayTransactionId,
      amountVnd: expiredTx.amountVnd, status: "LATE_PAID", source: "QUERY",
    });

    const repeat = await ctx.support(
      "POST", reconcilePath(order.orderId), LEAD_TOKEN, body);
    expect(repeat.status).toBe(200);
    expect(repeat.body).toMatchObject({ status: "LATE_PAID", duplicate: true });
    const conflict = await ctx.support(
      "POST", reconcilePath(order.orderId), LEAD_TOKEN,
      signedResult(expiredTx, {
        status: "FAILED", gatewayTransactionId: body.gatewayTransactionId,
      }));
    expect(conflict.status).toBe(409);
    expect(store.paymentTransactionsFor(order.orderId)[0].status).toBe("LATE_PAID");
    expect((await eventsOf(order.orderId, client.sessionId))
      .filter((e) => e.type === "PAYMENT_LATE_PAID")).toHaveLength(1);
  });

  it("late PAID via IPN keeps the existing assignee; late FAILED via query rejects", async () => {
    const opened = await openTransaction(store, ctx);
    const { client, order, record } = opened;
    await claim(order.orderId, AGENT1_TOKEN);
    const expiredTx = await expireOpen(opened);
    const body = signedResult(expiredTx);
    const res = await ctx.ipn(body);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "PAID", duplicate: false });
    expect(store.paymentTransactionsFor(order.orderId)[0].status).toBe("LATE_PAID");
    expect(record.status).toBe("HELD");
    expect(record.supportEscalatedAt).not.toBeNull();
    // Existing case keeps its assignee — never silently unassigned.
    expect((await store.getSupportCase(order.orderId))!.assignee).toBe("agent1");
    const events = await eventsOf(order.orderId, client.sessionId);
    const late = events.filter((e) => e.type === "PAYMENT_LATE_PAID");
    expect(late).toHaveLength(1);
    expect(late[0].payload).toMatchObject({ source: "IPN" });
    // Exact late repeat duplicates; FAILED after LATE_PAID conflicts.
    expect((await ctx.ipn(body)).body.duplicate).toBe(true);
    const conflict = await ctx.ipn(signedResult(expiredTx, {
      status: "FAILED", gatewayTransactionId: body.gatewayTransactionId,
    }));
    expect(conflict.status).toBe(409);

    // Late FAILED on an expired transaction: generic rejection, no write.
    const other = await openTransaction(store, ctx);
    const otherExpired = await expireOpen(other);
    const lateFailed = await ctx.support(
      "POST", reconcilePath(other.order.orderId), LEAD_TOKEN,
      signedResult(otherExpired, { status: "FAILED" }));
    expect(lateFailed.status).toBe(400);
    expect(lateFailed.body.code).toBe("PAYMENT_RECONCILIATION_REJECTED");
    const otherStored = store.paymentTransactionsFor(other.order.orderId)[0];
    expect(otherStored.status).toBe("EXPIRED");
    expect(otherStored.resultAt).toBeNull();
    expect(other.record.supportEscalatedAt).toBeNull();
  });

  it("store clock: OPEN past expiresAt + PAID query -> LATE_PAID (not swept first)", async () => {
    const { order, tx } = await openTransaction(store, ctx);
    const body = signedResult(tx);
    const result = await store.reconcilePaymentTransaction({
      paymentTransactionId: tx.paymentTransactionId,
      gatewayTransactionId: body.gatewayTransactionId,
      amountVnd: tx.amountVnd, currency: "VND", status: "PAID",
      orderId: order.orderId, staffId: "lead1", role: "support_lead",
      source: "QUERY",
      nowIso: new Date(new Date(tx.expiresAt).getTime() + 1000).toISOString(),
    });
    expect(result.outcome).toBe("APPLIED");
    expect(result.transaction?.status).toBe("LATE_PAID");
    expect((await store.getSupportCase(order.orderId))!.assignee).toBeNull();
  });

  it("return URL never changes state (GET, POST with CSRF, POST without)", async () => {
    const { client, order, record, tx } = await openTransaction(store, ctx);
    const before = (await eventsOf(order.orderId, client.sessionId)).length;
    const path = `/api/v1/payment-gateway/return?status=PAID&paymentTransactionId=${tx.paymentTransactionId}`;
    const get = await fetch(`${ctx.base}${path}`);
    expect(get.status).toBe(404);
    const postCsrf = await client.call("POST", path, { status: "PAID" });
    expect(postCsrf.status).toBe(404);
    const postRaw = await fetch(`${ctx.base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "PAID" }),
    });
    expect(postRaw.status).toBe(403); // no CSRF exemption for return
    const stored = store.paymentTransactionsFor(order.orderId)[0];
    expect(stored.status).toBe("OPEN");
    expect(stored.gatewayTransactionId).toBeNull();
    expect(record.status).toBe("HELD");
    expect((await eventsOf(order.orderId, client.sessionId)).length).toBe(before);
  });

  it("refund recording: partial keeps PAID, replay duplicates, key reuse conflicts, 100% -> REFUNDED", async () => {
    const { client, order, tx } = await openTransaction(store, ctx);
    const paid = signedResult(tx);
    expect((await ctx.ipn(paid)).status).toBe(200);
    await claim(order.orderId, AGENT1_TOKEN);
    const partial = {
      paymentTransactionId: tx.paymentTransactionId,
      amountVnd: 1000, reason: "CUSTOMER_REQUEST", evidenceRef: "EV-055-001",
    };
    const first = await ctx.support(
      "POST", refundsPath(order.orderId), AGENT1_TOKEN, partial,
      { "Idempotency-Key": "refund-055-a" });
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({
      duplicate: false, transactionStatus: "PAID",
      refundedTotalVnd: 1000, recordedOnly: true,
    });
    expect(first.body.refund).toMatchObject({
      paymentTransactionId: tx.paymentTransactionId,
      orderId: order.orderId, amountVnd: 1000, currency: "VND",
      reason: "CUSTOMER_REQUEST", evidenceRef: "EV-055-001",
      recordedBy: "agent1",
    });
    expect(store.paymentTransactionsFor(order.orderId)[0].status).toBe("PAID");
    const events = await eventsOf(order.orderId, client.sessionId);
    const recorded = events.filter((e) => e.type === "PAYMENT_REFUND_RECORDED");
    expect(recorded).toHaveLength(1);
    expect(recorded[0].payload).toMatchObject({
      refundId: first.body.refund.refundId, amountVnd: 1000,
      reason: "CUSTOMER_REQUEST", refundedTotalVnd: 1000,
      transactionStatus: "PAID",
    });
    expect(JSON.stringify(recorded[0].payload)).not.toContain("EV-055-001");
    const audit = store.supportAuditLog().filter(
      (e) => e.action === "PAYMENT_REFUND" && e.orderId === order.orderId);
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0].detail)).not.toContain("EV-055-001");

    // Same key + same payload: original record, nothing new written.
    const replay = await ctx.support(
      "POST", refundsPath(order.orderId), AGENT1_TOKEN, partial,
      { "Idempotency-Key": "refund-055-a" });
    expect(replay.status).toBe(200);
    expect(replay.body.duplicate).toBe(true);
    expect(replay.body.refund.refundId).toBe(first.body.refund.refundId);
    expect(store.paymentRefundsFor(order.orderId)).toHaveLength(1);
    // Same key + different payload: conflict.
    const conflict = await ctx.support(
      "POST", refundsPath(order.orderId), AGENT1_TOKEN,
      { ...partial, amountVnd: 2000 }, { "Idempotency-Key": "refund-055-a" });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(store.paymentRefundsFor(order.orderId)).toHaveLength(1);

    // Refund the rest: cumulative 100% -> REFUNDED.
    const rest = await ctx.support(
      "POST", refundsPath(order.orderId), AGENT1_TOKEN,
      {
        paymentTransactionId: tx.paymentTransactionId,
        amountVnd: tx.amountVnd - 1000,
        reason: "CUSTOMER_REQUEST", evidenceRef: "EV-055-002",
      },
      { "Idempotency-Key": "refund-055-b" });
    expect(rest.status).toBe(201);
    expect(rest.body).toMatchObject({
      transactionStatus: "REFUNDED", refundedTotalVnd: tx.amountVnd,
    });
    expect(store.paymentTransactionsFor(order.orderId)[0].status).toBe("REFUNDED");
    // Replay of the final recording still duplicates (not refused).
    const restReplay = await ctx.support(
      "POST", refundsPath(order.orderId), AGENT1_TOKEN,
      {
        paymentTransactionId: tx.paymentTransactionId,
        amountVnd: tx.amountVnd - 1000,
        reason: "CUSTOMER_REQUEST", evidenceRef: "EV-055-002",
      },
      { "Idempotency-Key": "refund-055-b" });
    expect(restReplay.status).toBe(200);
    expect(restReplay.body.duplicate).toBe(true);
    // Nothing more can be refunded.
    const extra = await ctx.support(
      "POST", refundsPath(order.orderId), AGENT1_TOKEN,
      {
        paymentTransactionId: tx.paymentTransactionId,
        amountVnd: 1, reason: "OTHER", evidenceRef: "EV-055-003",
      },
      { "Idempotency-Key": "refund-055-c" });
    expect(extra.status).toBe(422);
    expect(store.paymentRefundsFor(order.orderId)).toHaveLength(2);
    // The original PAID IPN repeat still duplicates after REFUNDED.
    const ipnRepeat = await ctx.ipn(paid);
    expect(ipnRepeat.status).toBe(200);
    expect(ipnRepeat.body.duplicate).toBe(true);
  });

  it("refund cap: cumulative total may not exceed the paid amount (422, nothing written)", async () => {
    const opened = await openTransaction(store, ctx);
    const { order } = opened;
    const expiredTx = await expireOpen(opened);
    const late = await ctx.support(
      "POST", reconcilePath(order.orderId), LEAD_TOKEN, signedResult(expiredTx));
    expect(late.body.status).toBe("LATE_PAID");
    const tooMuch = await ctx.support(
      "POST", refundsPath(order.orderId), LEAD_TOKEN,
      {
        paymentTransactionId: expiredTx.paymentTransactionId,
        amountVnd: expiredTx.amountVnd + 1,
        reason: "LATE_PAYMENT", evidenceRef: "EV-055-101",
      },
      { "Idempotency-Key": "refund-055-cap-1" });
    expect(tooMuch.status).toBe(422);
    expect(tooMuch.body.code).toBe("PAYMENT_REFUND_EXCEEDS_PAID");
    expect(store.paymentRefundsFor(order.orderId)).toHaveLength(0);
    expect(store.paymentTransactionsFor(order.orderId)[0].status).toBe("LATE_PAID");

    const almost = await ctx.support(
      "POST", refundsPath(order.orderId), LEAD_TOKEN,
      {
        paymentTransactionId: expiredTx.paymentTransactionId,
        amountVnd: expiredTx.amountVnd - 1000,
        reason: "LATE_PAYMENT", evidenceRef: "EV-055-102",
      },
      { "Idempotency-Key": "refund-055-cap-2" });
    expect(almost.status).toBe(201);
    expect(almost.body.transactionStatus).toBe("LATE_PAID");
    const overCumulative = await ctx.support(
      "POST", refundsPath(order.orderId), LEAD_TOKEN,
      {
        paymentTransactionId: expiredTx.paymentTransactionId,
        amountVnd: 2000, reason: "LATE_PAYMENT", evidenceRef: "EV-055-103",
      },
      { "Idempotency-Key": "refund-055-cap-3" });
    expect(overCumulative.status).toBe(422);
    expect(overCumulative.body.code).toBe("PAYMENT_REFUND_EXCEEDS_PAID");
    const final = await ctx.support(
      "POST", refundsPath(order.orderId), LEAD_TOKEN,
      {
        paymentTransactionId: expiredTx.paymentTransactionId,
        amountVnd: 1000, reason: "LATE_PAYMENT", evidenceRef: "EV-055-104",
      },
      { "Idempotency-Key": "refund-055-cap-4" });
    expect(final.status).toBe(201);
    expect(final.body.transactionStatus).toBe("REFUNDED");
    expect(store.paymentRefundsFor(order.orderId)).toHaveLength(2);
  });

  it("refund guards: unpaid/failed 422, unknown/other-order 404, validation 400, scope 403", async () => {
    const { order, tx } = await openTransaction(store, ctx);
    const other = await openTransaction(store, ctx);
    const refundBody = (over: Record<string, unknown> = {}) => ({
      paymentTransactionId: tx.paymentTransactionId,
      amountVnd: 1000, reason: "OTHER", evidenceRef: "EV-055-201",
      ...over,
    });
    let keySeq = 0;
    const attempt = (body: unknown, headers: Record<string, string> = {},
      token: string = LEAD_TOKEN, orderId: string = order.orderId) =>
      ctx.support("POST", refundsPath(orderId), token, body,
        { "Idempotency-Key": `refund-055-guard-${++keySeq}`, ...headers });

    // OPEN transaction: nothing paid yet.
    const openRefund = await attempt(refundBody());
    expect(openRefund.status).toBe(422);
    expect(openRefund.body.code).toBe("PAYMENT_REFUND_NOT_ALLOWED");
    // Unknown and other-order transactions: same 404.
    const unknown = await attempt(refundBody({
      paymentTransactionId: "00000000-0000-4000-8000-000000000055",
    }));
    expect(unknown.status).toBe(404);
    const crossOrder = await attempt(refundBody({
      paymentTransactionId: other.tx.paymentTransactionId,
    }));
    expect(crossOrder.status).toBe(404);
    expect(crossOrder.body.code).toBe(unknown.body.code);
    // Validation: missing key, bad reason/evidence/amount.
    expect((await ctx.support("POST", refundsPath(order.orderId), LEAD_TOKEN,
      refundBody())).status).toBe(400);
    expect((await attempt(refundBody({ reason: "WHATEVER" }))).status).toBe(400);
    expect((await attempt(refundBody({ evidenceRef: "has space" }))).status).toBe(400);
    expect((await attempt(refundBody({ evidenceRef: "a@example.com" }))).status).toBe(400);
    expect((await attempt(refundBody({ evidenceRef: "" }))).status).toBe(400);
    expect((await attempt(refundBody({ amountVnd: 0 }))).status).toBe(400);
    expect((await attempt(refundBody({ amountVnd: 1000.5 }))).status).toBe(400);
    expect(store.paymentRefundsFor(order.orderId)).toHaveLength(0);

    // FAILED transaction: not refundable either.
    expect((await ctx.ipn(signedResult(tx, { status: "FAILED" }))).status).toBe(200);
    const failedRefund = await attempt(refundBody());
    expect(failedRefund.status).toBe(422);
    expect(failedRefund.body.code).toBe("PAYMENT_REFUND_NOT_ALLOWED");

    // Scope: another staff member's case -> 403 + DENIED audit.
    const scoped = await openTransaction(store, ctx);
    expect((await ctx.ipn(signedResult(scoped.tx))).status).toBe(200);
    await claim(scoped.order.orderId, AGENT1_TOKEN);
    const denied = await ctx.support(
      "POST", refundsPath(scoped.order.orderId), AGENT2_TOKEN,
      {
        paymentTransactionId: scoped.tx.paymentTransactionId,
        amountVnd: 1000, reason: "OTHER", evidenceRef: "EV-055-202",
      },
      { "Idempotency-Key": "refund-055-scope" });
    expect(denied.status).toBe(403);
    expect(store.supportAuditLog().some(
      (e) => e.action === "DENIED" && e.orderId === scoped.order.orderId &&
        e.detail.attempted === "PAYMENT_REFUND")).toBe(true);
    expect(store.paymentRefundsFor(scoped.order.orderId)).toHaveLength(0);
  });

  it("concurrent refunds cannot overshoot; concurrent same-key records once", async () => {
    const { client, order, tx } = await openTransaction(store, ctx);
    expect((await ctx.ipn(signedResult(tx))).status).toBe(200);
    const full = {
      paymentTransactionId: tx.paymentTransactionId,
      amountVnd: tx.amountVnd, reason: "DUPLICATE_PAYMENT",
      evidenceRef: "EV-055-301",
    };
    const results = await Promise.all([
      ctx.support("POST", refundsPath(order.orderId), LEAD_TOKEN, full,
        { "Idempotency-Key": "refund-055-race-a" }),
      ctx.support("POST", refundsPath(order.orderId), LEAD_TOKEN,
        { ...full, evidenceRef: "EV-055-302" },
        { "Idempotency-Key": "refund-055-race-b" }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 422]);
    expect(store.paymentRefundsFor(order.orderId)).toHaveLength(1);
    expect(store.paymentTransactionsFor(order.orderId)[0].status).toBe("REFUNDED");
    const events = await eventsOf(order.orderId, client.sessionId);
    expect(events.filter((e) => e.type === "PAYMENT_REFUND_RECORDED"))
      .toHaveLength(1);

    const second = await openTransaction(store, ctx);
    expect((await ctx.ipn(signedResult(second.tx))).status).toBe(200);
    const sameKeyBody = {
      paymentTransactionId: second.tx.paymentTransactionId,
      amountVnd: 1000, reason: "OTHER", evidenceRef: "EV-055-303",
    };
    const sameKey = await Promise.all([
      ctx.support("POST", refundsPath(second.order.orderId), LEAD_TOKEN,
        sameKeyBody, { "Idempotency-Key": "refund-055-race-same" }),
      ctx.support("POST", refundsPath(second.order.orderId), LEAD_TOKEN,
        sameKeyBody, { "Idempotency-Key": "refund-055-race-same" }),
    ]);
    expect(sameKey.map((r) => r.status).sort()).toEqual([200, 201]);
    expect(sameKey[0].body.refund.refundId).toBe(sameKey[1].body.refund.refundId);
    expect(store.paymentRefundsFor(second.order.orderId)).toHaveLength(1);
  });

  it("disabled gateway: reconciliation and refunds 404 like unknown routes", async () => {
    const { order, tx } = await openTransaction(store, ctx);
    const disabled = await start(store, { paymentGatewayMode: "disabled" });
    const reconcile = await disabled.support(
      "POST", reconcilePath(order.orderId), LEAD_TOKEN, signedResult(tx));
    expect(reconcile.status).toBe(404);
    expect(reconcile.body.code).toBe("NOT_FOUND");
    const refund = await disabled.support(
      "POST", refundsPath(order.orderId), LEAD_TOKEN,
      {
        paymentTransactionId: tx.paymentTransactionId,
        amountVnd: 1000, reason: "OTHER", evidenceRef: "EV-055-401",
      },
      { "Idempotency-Key": "refund-055-disabled" });
    expect(refund.status).toBe(404);
    expect(refund.body.code).toBe("NOT_FOUND");
    expect(store.paymentTransactionsFor(order.orderId)[0].status).toBe("OPEN");
    expect(store.paymentRefundsFor(order.orderId)).toHaveLength(0);
  });
});
