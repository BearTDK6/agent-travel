/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * Follow-up #123 (OTA-066): never open a second payable session once
 * money was already collected for the order.
 *
 * While net collected > 0 (PAID/LATE_PAID not fully refunded, partial
 * refunds included) createOrReusePaymentTransaction refuses with
 * 409 PAYMENT_ALREADY_COLLECTED and writes nothing — it does not
 * create a new transaction and does not hand a still-live OPEN
 * session back for a second payment. Once refunds bring the net to
 * zero (REFUNDED) a fresh transaction may open again. Ordering:
 * wrong session 404 first, eligibility 422 next, then the 409 —
 * before the expiry sweep, reuse and the OTA-074 kill-switch, so a
 * 409 writes nothing at all (not even an EXPIRED sweep).
 * Fake gateway only; every id/amount below is fake test data.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { DEFAULT_SYSTEM_CONFIG } from "@ota/contracts";
import { createApp } from "../src/app.js";
import { InMemoryStore, StoreError } from "../src/store.js";

const MIN = 60_000;
const servers: Server[] = [];
afterAll(() => servers.forEach((s) => s.close()));

async function start(store: InMemoryStore) {
  const server = createApp(store, undefined, {
    paymentGatewayMode: "fake",
    paymentGatewayIpn: {
      merchantId: "fake-merchant-123", secret: "fake-ipn-secret-123-test-only",
    },
  }).listen(0);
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
  return { newClient };
}

const futureDate = () =>
  new Date(Date.now() + 14 * 24 * 3600_000).toISOString().slice(0, 10);

/** HELD order (deadline +4h) created through the real HTTP flow. */
async function heldOrder(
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
  }, { "Idempotency-Key": `ota123-${Math.random()}` });
  expect(order.status).toBe(201);
  const record = await store.getOrder(order.body.orderId, client.sessionId);
  expect(record).not.toBeNull();
  const t0 = Date.now();
  record!.status = "HELD";
  record!.holdUntil = new Date(t0 + 240 * MIN).toISOString();
  record!.payBy = record!.holdUntil;
  return { client, orderId: order.body.orderId as string, record: record!, t0 };
}

describe("follow-up #123: no second payment session after collection", () => {
  let store: InMemoryStore;
  let ctx: Awaited<ReturnType<typeof start>>;
  beforeAll(async () => {
    store = new InMemoryStore({
      ...DEFAULT_SYSTEM_CONFIG,
      featureFlags: { hold: true, payment: true, ticketing: true },
    });
    ctx = await start(store);
  });

  let refSeq = 0;
  const open = (orderId: string, sessionId: string, nowMs: number) =>
    store.createOrReusePaymentTransaction(
      orderId, sessionId, new Date(nowMs).toISOString());
  const pay = async (
    tx: { paymentTransactionId: string; amountVnd: number }, nowMs: number,
  ) => {
    const res = await store.applyPaymentIpn({
      paymentTransactionId: tx.paymentTransactionId,
      gatewayTransactionId: `fake-gw-123-${++refSeq}`,
      amountVnd: tx.amountVnd, currency: "VND", status: "PAID",
      nowIso: new Date(nowMs).toISOString(),
    });
    expect(res.outcome).toBe("APPLIED");
    return res.transaction!;
  };
  const refund = (
    orderId: string, txId: string, amountVnd: number, nowMs: number,
  ) => store.recordPaymentRefund({
    orderId, staffId: "lead1", role: "support_lead",
    paymentTransactionId: txId, amountVnd,
    reason: "CUSTOMER_REQUEST", evidenceRef: "EV-123-FAKE",
    idempotencyKey: `refund-123-${++refSeq}`,
    nowIso: new Date(nowMs).toISOString(),
  });
  const createdEvents = async (orderId: string, sessionId: string) =>
    (await store.listOrderEvents(orderId, sessionId))
      .filter((e) => e.type === "PAYMENT_TRANSACTION_CREATED");
  const expect409 = async (p: Promise<unknown>) => {
    const err = await p.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreError);
    expect(err).toMatchObject({ status: 409, code: "PAYMENT_ALREADY_COLLECTED" });
  };

  it("PAID then opening again -> 409 over HTTP, no new row or event", async () => {
    const { client, orderId, t0 } = await heldOrder(store, ctx.newClient);
    const first = await open(orderId, client.sessionId, t0);
    const paid = await pay(first.transaction, t0 + MIN);
    expect(paid.status).toBe("PAID");

    const res = await client.call(
      "POST", `/api/v1/orders/${orderId}/payment-transactions`, {});
    expect(res.status).toBe(409);
    expect(res.body.error?.code ?? res.body.code)
      .toBe("PAYMENT_ALREADY_COLLECTED");
    expect(store.paymentTransactionsFor(orderId)).toHaveLength(1);
    expect(await createdEvents(orderId, client.sessionId)).toHaveLength(1);
  });

  it("PAID + a still-live OPEN session -> 409, never reused, nothing swept", async () => {
    const { client, orderId, t0 } = await heldOrder(store, ctx.newClient);
    const first = await open(orderId, client.sessionId, t0);
    await pay(first.transaction, t0 + MIN);
    // Legacy/pre-#123 state the normal flow can no longer produce: a
    // second OPEN row next to the PAID one. It must not be handed
    // back, and the 409 must not even sweep it once it is stale.
    const legacyOpen = {
      ...first.transaction,
      paymentTransactionId: "00000000-0000-4000-8000-000000000123",
      status: "OPEN" as const,
      gatewayTransactionId: null, resultAt: null,
      expiresAt: new Date(t0 + 30 * MIN).toISOString(),
      createdAt: new Date(t0 + 2 * MIN).toISOString(),
    };
    (store as any).paymentTransactions.push(legacyOpen);

    await expect409(open(orderId, client.sessionId, t0 + 3 * MIN));
    // Past the legacy OPEN expiry: still 409 and still stored OPEN —
    // the refusal writes nothing, sweep included.
    await expect409(open(orderId, client.sessionId, t0 + 31 * MIN));
    const rows = store.paymentTransactionsFor(orderId);
    expect(rows.map((r) => r.status)).toEqual(["PAID", "OPEN"]);
    expect(await createdEvents(orderId, client.sessionId)).toHaveLength(1);
  });

  it("LATE_PAID not fully refunded -> 409 (live OPEN not reused)", async () => {
    const { client, orderId, t0 } = await heldOrder(store, ctx.newClient);
    const first = await open(orderId, client.sessionId, t0);
    // First session expires, a replacement opens, then the first
    // one's verified PAID lands late -> LATE_PAID + live OPEN.
    const second = await open(orderId, client.sessionId, t0 + 16 * MIN);
    expect(second.reused).toBe(false);
    const late = await pay(first.transaction, t0 + 17 * MIN);
    expect(late.status).toBe("LATE_PAID");

    await expect409(open(orderId, client.sessionId, t0 + 18 * MIN));
    expect(store.paymentTransactionsFor(orderId).map((r) => r.status))
      .toEqual(["LATE_PAID", "OPEN"]);
    expect(await createdEvents(orderId, client.sessionId)).toHaveLength(2);
  });

  it("partial refund -> still 409; full refund (net zero) -> opens fresh", async () => {
    const { client, orderId, t0 } = await heldOrder(store, ctx.newClient);
    const first = await open(orderId, client.sessionId, t0);
    const paid = await pay(first.transaction, t0 + MIN);

    await refund(orderId, paid.paymentTransactionId, 1000, t0 + 2 * MIN);
    await expect409(open(orderId, client.sessionId, t0 + 3 * MIN));
    expect(store.paymentTransactionsFor(orderId)).toHaveLength(1);

    const done = await refund(
      orderId, paid.paymentTransactionId,
      paid.amountVnd - 1000, t0 + 4 * MIN);
    expect(done.transactionStatus).toBe("REFUNDED");
    const fresh = await open(orderId, client.sessionId, t0 + 5 * MIN);
    expect(fresh.reused).toBe(false);
    expect(fresh.transaction.status).toBe("OPEN");
    expect(fresh.transaction.paymentTransactionId)
      .not.toBe(paid.paymentTransactionId);
    expect(store.paymentTransactionsFor(orderId).map((r) => r.status))
      .toEqual(["REFUNDED", "OPEN"]);
  });

  it("concurrent opens after PAID all 409, no extra rows or events", async () => {
    const { client, orderId, t0 } = await heldOrder(store, ctx.newClient);
    const first = await open(orderId, client.sessionId, t0);
    await pay(first.transaction, t0 + MIN);

    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        open(orderId, client.sessionId, t0 + 2 * MIN)));
    for (const r of results) {
      expect(r.status).toBe("rejected");
      if (r.status === "rejected") {
        expect(r.reason).toMatchObject({
          status: 409, code: "PAYMENT_ALREADY_COLLECTED",
        });
      }
    }
    expect(store.paymentTransactionsFor(orderId)).toHaveLength(1);
    expect(await createdEvents(orderId, client.sessionId)).toHaveLength(1);
  });

  it("wrong session after PAID is still a plain 404, nothing leaked", async () => {
    const { client, orderId, t0 } = await heldOrder(store, ctx.newClient);
    const first = await open(orderId, client.sessionId, t0);
    await pay(first.transaction, t0 + MIN);

    const err = await open(orderId, "wrong-session-123", t0 + 2 * MIN)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreError);
    expect(err).toMatchObject({ status: 404 });
    expect((err as StoreError).code).not.toBe("PAYMENT_ALREADY_COLLECTED");
    expect(store.paymentTransactionsFor(orderId)).toHaveLength(1);
  });

  it("eligibility 422 still wins over the 409 (blocked after PAID)", async () => {
    const { client, orderId, record, t0 } = await heldOrder(store, ctx.newClient);
    const first = await open(orderId, client.sessionId, t0);
    await pay(first.transaction, t0 + MIN);
    record.priceMismatchAt = new Date(t0 + 2 * MIN).toISOString();

    const err = await open(orderId, client.sessionId, t0 + 3 * MIN)
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 422, code: "PAYMENT_BLOCKED" });
    expect(store.paymentTransactionsFor(orderId)).toHaveLength(1);
  });
});
