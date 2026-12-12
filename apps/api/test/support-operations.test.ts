/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * OTA-060 (#61): operations queues on the support console.
 *
 * The server derives paid-not-ticketed / discrepancy classification
 * from recorded facts (PAID/LATE_PAID, recorded refunds, latest
 * ticketing attempt, order flags) in the store — before the search
 * limit — and only offers record-refund / issue-ticket /
 * reconcile-ticketing while the matching fake mode is enabled and
 * the order is eligible. Fake gateway + fake ticketing only; every
 * id/secret/evidence code below is a fake test value, no real money
 * or ticket moves.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import {
  signPaymentIpn,
  type PaymentIpnSignedPayload,
} from "../src/payment-gateway.js";
import { InMemoryStore } from "../src/store.js";
import { DEFAULT_SYSTEM_CONFIG } from "@ota/contracts";
import { FakeTicketingProvider } from "../src/ticketing.js";

const MIN = 60_000;
const MERCHANT = "fake-merchant-060";
const SECRET = "fake-ipn-secret-060-test-only";
const LEAD_TOKEN = "lead-token-060-0123456789abcdef";
const AGENT1_TOKEN = "agent1-token-060-0123456789abcdef";
const AGENT2_TOKEN = "agent2-token-060-0123456789abcdef";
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
    return { call, sessionId: cookie.split("=")[1].split(".")[0] };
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

let gatewayRefSeq = 0;
/** HELD order via the real HTTP flow (worker outcome simulated on
 *  the in-memory record, like the OTA-055/056 tests), plus a payment
 *  transaction; `pay` records a verified PAID via the fake IPN. */
async function heldOrder(
  store: InMemoryStore,
  ctx: Awaited<ReturnType<typeof start>>,
  opts: { pay?: boolean } = {},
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
  }, { "Idempotency-Key": `ota060-${randomUUID()}` });
  expect(order.status).toBe(201);
  const record = await store.getOrder(order.body.orderId, client.sessionId);
  expect(record).not.toBeNull();
  record!.status = "HELD";
  record!.holdUntil = new Date(Date.now() + 60 * MIN).toISOString();
  record!.payBy = record!.holdUntil;
  record!.pnr = "FAKEPN";
  record!.holdCode = "FAKEPN";
  record!.legs = [{
    direction: "outbound", status: "HELD", pnr: "FAKEPN",
    passengerCount: 1, departureAt: record!.offer.departureAt ?? null,
    previousDepartureAt: null, scheduleChanged: false, reason: null,
  }];
  const tx = await client.call(
    "POST", `/api/v1/orders/${order.body.orderId}/payment-transactions`, {});
  expect(tx.status).toBe(201);
  const payTx = async (paymentTransactionId: string, amountVnd: number) => {
    const payload: PaymentIpnSignedPayload = {
      merchantId: MERCHANT,
      paymentTransactionId,
      gatewayTransactionId: `fake-gw-060-${++gatewayRefSeq}`,
      amountVnd,
      currency: "VND",
      status: "PAID",
    };
    const paid = await ctx.ipn({ ...payload, signature: signPaymentIpn(payload, SECRET) });
    expect(paid.status).toBe(200);
    return payload.gatewayTransactionId;
  };
  let gatewayRef: string | null = null;
  if (opts.pay !== false) {
    gatewayRef = await payTx(tx.body.paymentTransactionId, tx.body.amountVnd);
    expect(store.paymentTransactionsFor(order.body.orderId)[0].status).toBe("PAID");
  }
  return { client, order: order.body, record: record!, tx: tx.body, payTx, gatewayRef };
}

describe("OTA-060 support operations queues (#61)", () => {
  let store: InMemoryStore;
  let provider: FakeTicketingProvider;
  let ctx: Awaited<ReturnType<typeof start>>;
  /** Same store, fake modes OFF — actions hidden, endpoints 404. */
  let offCtx: Awaited<ReturnType<typeof start>>;
  beforeAll(async () => {
    savedStaffEnv = process.env.SUPPORT_STAFF;
    process.env.SUPPORT_STAFF = STAFF_ENV;
    store = new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } });
    provider = new FakeTicketingProvider("success");
    ctx = await start(store, {
      paymentGatewayMode: "fake",
      paymentGatewayIpn: { merchantId: MERCHANT, secret: SECRET },
      ticketingMode: "fake",
      ticketingProvider: provider,
    });
    offCtx = await start(store, {});
  });

  const detail = async (orderId: string, token = AGENT1_TOKEN) => {
    const res = await ctx.support("GET", `/api/v1/support/orders/${orderId}`, token);
    expect(res.status).toBe(200);
    return res.body;
  };
  const queueIds = async (query: string, token = AGENT1_TOKEN) => {
    const res = await ctx.support("GET", `/api/v1/support/orders?${query}`, token);
    expect(res.status).toBe(200);
    return res.body.orders.map((o: any) => o.orderId) as string[];
  };
  const claim = async (orderId: string, token = AGENT1_TOKEN) => {
    const res = await ctx.support("POST", `/api/v1/support/orders/${orderId}/claim`, token, {});
    expect(res.status).toBe(200);
  };

  it("PAID + eligible: paid-not-ticketed only, refund+issue actions with ids, one claimer", async () => {
    const { order, tx, gatewayRef } = await heldOrder(store, ctx);
    const view = await detail(order.orderId);
    expect(view.operations.queues).toEqual(["paid-not-ticketed"]);
    expect(view.operations.discrepancyReasons).toEqual([]);
    expect(view.operations.payment).toMatchObject({
      state: "paid",
      paidAmountVnd: tx.amountVnd,
      refundedTotalVnd: 0,
      refundableVnd: tx.amountVnd,
      paymentTransactionId: tx.paymentTransactionId,
    });
    expect(view.operations.payment.resultAt).not.toBeNull();
    expect(view.operations.ticketing).toMatchObject({
      state: "not-started", documents: [],
      paymentTransactionId: tx.paymentTransactionId,
    });
    expect(view.operations.ticketing.attemptId).toBeUndefined();
    expect(view.actions).toEqual([
      "claim", "note", "sync", "release", "record-refund", "issue-ticket",
    ]);
    // No gateway ref / redirect / full PNR / PII in the operations view.
    const json = JSON.stringify(view);
    expect(json).not.toContain(gatewayRef);
    expect(json).not.toContain("redirectUrl");
    expect(json).not.toContain("gatewayTransactionId");
    expect(json).not.toContain("FAKEPN");
    expect(json).not.toContain("a@example.com");
    expect(json).not.toContain("0901234567");
    expect(json).not.toContain("1990-01-01");

    expect(await queueIds("queue=paid-not-ticketed")).toContain(order.orderId);
    expect(await queueIds("queue=discrepancy")).not.toContain(order.orderId);
    // Queue combines with assignee/code/status.
    expect(await queueIds(`queue=paid-not-ticketed&code=${order.orderCode}`))
      .toEqual([order.orderId]);
    expect(await queueIds("queue=paid-not-ticketed&status=TICKETED"))
      .not.toContain(order.orderId);

    // One claimer per case; the other staff member cannot write.
    await claim(order.orderId);
    const conflict = await ctx.support(
      "POST", `/api/v1/support/orders/${order.orderId}/claim`, AGENT2_TOKEN, {});
    expect(conflict.status).toBe(409);
    expect(await queueIds("queue=paid-not-ticketed&assignee=me", AGENT1_TOKEN))
      .toContain(order.orderId);
    expect(await queueIds("queue=paid-not-ticketed&assignee=me", AGENT2_TOKEN))
      .not.toContain(order.orderId);
    const refundDenied = await ctx.support(
      "POST", `/api/v1/support/orders/${order.orderId}/payment-refunds`,
      AGENT2_TOKEN,
      {
        paymentTransactionId: tx.paymentTransactionId, amountVnd: 1000,
        reason: "OTHER", evidenceRef: "EV-060-DENIED",
      },
      { "Idempotency-Key": "ota060-denied-refund" });
    expect(refundDenied.status).toBe(403);
    const issueDenied = await ctx.support(
      "POST", `/api/v1/support/orders/${order.orderId}/ticketing`,
      AGENT2_TOKEN,
      { paymentTransactionId: tx.paymentTransactionId },
      { "Idempotency-Key": "ota060-denied-issue" });
    expect(issueDenied.status).toBe(403);
    expect(store.paymentRefundsFor(order.orderId)).toHaveLength(0);
    expect(store.ticketingAttemptsFor(order.orderId)).toHaveLength(0);
  });

  it("unpaid (OPEN) is in neither queue and offers no money/ticket action", async () => {
    const { order } = await heldOrder(store, ctx, { pay: false });
    const view = await detail(order.orderId);
    expect(view.operations.queues).toEqual([]);
    expect(view.operations.payment).toMatchObject({
      state: "open", paidAmountVnd: 0, refundedTotalVnd: 0, refundableVnd: 0,
    });
    expect(view.operations.payment.paymentTransactionId).toBeUndefined();
    expect(view.actions).toEqual(["claim", "note", "sync", "release"]);
    expect(await queueIds("queue=paid-not-ticketed")).not.toContain(order.orderId);
    expect(await queueIds("queue=discrepancy")).not.toContain(order.orderId);
  });

  it("ticketed: leaves both queues, documents ***last4, no refund/issue action or ids", async () => {
    provider.scenario = "success";
    const { order, tx } = await heldOrder(store, ctx);
    await claim(order.orderId);
    const issued = await ctx.support(
      "POST", `/api/v1/support/orders/${order.orderId}/ticketing`,
      AGENT1_TOKEN,
      { paymentTransactionId: tx.paymentTransactionId },
      { "Idempotency-Key": `ota060-issue-${randomUUID()}` });
    expect(issued.status).toBe(201);
    expect(issued.body.status).toBe("TICKETED");

    const view = await detail(order.orderId);
    expect(view.status).toBe("TICKETED");
    expect(view.operations.queues).toEqual([]);
    expect(view.operations.ticketing.state).toBe("ticketed");
    expect(view.operations.ticketing.documents).toHaveLength(1);
    expect(view.operations.ticketing.documents[0].documentMasked)
      .toMatch(/^\*\*\*\d{4}$/);
    expect(view.operations.ticketing.attemptId).toBeUndefined();
    expect(view.operations.ticketing.paymentTransactionId).toBeUndefined();
    expect(view.operations.payment.paymentTransactionId).toBeUndefined();
    expect(view.actions).toEqual(["claim", "note", "sync", "release"]);
    expect(await queueIds("queue=paid-not-ticketed")).not.toContain(order.orderId);
  });

  it("partial refund: discrepancy PARTIAL_REFUND, still paid-not-ticketed, issue hidden, evidence never shown", async () => {
    const { order, tx } = await heldOrder(store, ctx);
    await claim(order.orderId);
    const partial = Math.floor(tx.amountVnd / 3);
    const recorded = await ctx.support(
      "POST", `/api/v1/support/orders/${order.orderId}/payment-refunds`,
      AGENT1_TOKEN,
      {
        paymentTransactionId: tx.paymentTransactionId, amountVnd: partial,
        reason: "CUSTOMER_REQUEST", evidenceRef: "EV-060-SECRET-EVIDENCE",
      },
      { "Idempotency-Key": `ota060-refund-${randomUUID()}` });
    expect(recorded.status).toBe(201);
    expect(recorded.body.recordedOnly).toBe(true);

    const view = await detail(order.orderId);
    expect(view.operations.queues).toEqual(["paid-not-ticketed", "discrepancy"]);
    expect(view.operations.discrepancyReasons).toEqual(["PARTIAL_REFUND"]);
    expect(view.operations.payment).toMatchObject({
      state: "partially-refunded",
      refundedTotalVnd: partial,
      refundableVnd: tx.amountVnd - partial,
      paymentTransactionId: tx.paymentTransactionId,
    });
    // A recorded refund blocks issuance (OTA-056) but not more refund
    // recording.
    expect(view.actions).toContain("record-refund");
    expect(view.actions).not.toContain("issue-ticket");
    expect(JSON.stringify(view)).not.toContain("EV-060-SECRET-EVIDENCE");
    expect(JSON.stringify(view)).not.toContain("evidenceRef");
    expect(await queueIds("queue=discrepancy")).toContain(order.orderId);
  });

  it("full refund: resolved — neither queue, state refunded, no actions", async () => {
    const { order, tx } = await heldOrder(store, ctx);
    await claim(order.orderId);
    const recorded = await ctx.support(
      "POST", `/api/v1/support/orders/${order.orderId}/payment-refunds`,
      AGENT1_TOKEN,
      {
        paymentTransactionId: tx.paymentTransactionId,
        amountVnd: tx.amountVnd,
        reason: "CUSTOMER_REQUEST", evidenceRef: "EV-060-FULL",
      },
      { "Idempotency-Key": `ota060-refund-${randomUUID()}` });
    expect(recorded.status).toBe(201);
    expect(recorded.body.transactionStatus).toBe("REFUNDED");

    const view = await detail(order.orderId);
    expect(view.operations.queues).toEqual([]);
    expect(view.operations.discrepancyReasons).toEqual([]);
    expect(view.operations.payment).toMatchObject({
      state: "refunded", refundableVnd: 0,
    });
    expect(view.actions).toEqual(["claim", "note", "sync", "release"]);
  });

  it("LATE_PAID: discrepancy + paid-not-ticketed, refund offered, issue never; full refund resolves", async () => {
    const { order, tx } = await heldOrder(store, ctx, { pay: false });
    // Expire the transaction, then the verified PAID arrives late.
    const stored = (store as any).paymentTransactions
      .find((t: any) => t.paymentTransactionId === tx.paymentTransactionId);
    stored.expiresAt = new Date(Date.now() - MIN).toISOString();
    const payload: PaymentIpnSignedPayload = {
      merchantId: MERCHANT,
      paymentTransactionId: tx.paymentTransactionId,
      gatewayTransactionId: `fake-gw-060-${++gatewayRefSeq}`,
      amountVnd: tx.amountVnd, currency: "VND", status: "PAID",
    };
    const late = await ctx.ipn({ ...payload, signature: signPaymentIpn(payload, SECRET) });
    expect(late.status).toBe(200);
    expect(store.paymentTransactionsFor(order.orderId)[0].status).toBe("LATE_PAID");

    const view = await detail(order.orderId);
    expect(view.operations.queues).toEqual(["paid-not-ticketed", "discrepancy"]);
    expect(view.operations.discrepancyReasons).toEqual(["LATE_PAID"]);
    expect(view.operations.payment.state).toBe("late-paid");
    expect(view.actions).toContain("record-refund");
    expect(view.actions).not.toContain("issue-ticket");

    await claim(order.orderId);
    const recorded = await ctx.support(
      "POST", `/api/v1/support/orders/${order.orderId}/payment-refunds`,
      AGENT1_TOKEN,
      {
        paymentTransactionId: tx.paymentTransactionId,
        amountVnd: tx.amountVnd,
        reason: "LATE_PAYMENT", evidenceRef: "EV-060-LATE",
      },
      { "Idempotency-Key": `ota060-refund-${randomUUID()}` });
    expect(recorded.status).toBe(201);
    const after = await detail(order.orderId);
    expect(after.operations.queues).toEqual([]);
    expect(after.operations.payment.state).toBe("refunded");
  });

  it("price mismatch / schedule change / PARTIAL / past deadline: discrepancy reasons, issue hidden", async () => {
    const price = await heldOrder(store, ctx);
    price.record.priceMismatchAt = new Date().toISOString();
    let view = await detail(price.order.orderId);
    expect(view.operations.discrepancyReasons).toEqual(["PRICE_MISMATCH"]);
    expect(view.operations.queues).toEqual(["paid-not-ticketed", "discrepancy"]);
    expect(view.actions).not.toContain("issue-ticket");
    expect(view.actions).toContain("record-refund");

    const schedule = await heldOrder(store, ctx);
    schedule.record.scheduleChangedAt = new Date().toISOString();
    view = await detail(schedule.order.orderId);
    expect(view.operations.discrepancyReasons).toEqual(["SCHEDULE_CHANGED"]);
    expect(view.actions).not.toContain("issue-ticket");

    const partial = await heldOrder(store, ctx);
    partial.record.status = "PARTIAL";
    view = await detail(partial.order.orderId);
    expect(view.operations.discrepancyReasons).toEqual(["PAYMENT_BLOCKED"]);
    expect(view.actions).not.toContain("issue-ticket");

    const stale = await heldOrder(store, ctx);
    stale.record.holdUntil = new Date(Date.now() - MIN).toISOString();
    stale.record.payBy = stale.record.holdUntil;
    view = await detail(stale.order.orderId);
    expect(view.operations.discrepancyReasons).toEqual(["PAID_NOT_TICKETABLE"]);
    expect(view.operations.queues).toEqual(["paid-not-ticketed", "discrepancy"]);
    expect(view.actions).not.toContain("issue-ticket");
    expect(view.actions).toContain("record-refund");
  });

  it("ticketing UNKNOWN offers reconcile only; FAILED re-offers issue", async () => {
    provider.scenario = "timeout-not-issued";
    const { order, tx } = await heldOrder(store, ctx);
    await claim(order.orderId);
    const issued = await ctx.support(
      "POST", `/api/v1/support/orders/${order.orderId}/ticketing`,
      AGENT1_TOKEN,
      { paymentTransactionId: tx.paymentTransactionId },
      { "Idempotency-Key": `ota060-issue-${randomUUID()}` });
    expect(issued.status).toBe(202);
    expect(issued.body.status).toBe("UNKNOWN");

    let view = await detail(order.orderId);
    expect(view.operations.ticketing.state).toBe("unknown");
    expect(view.operations.ticketing.attemptId).toBe(issued.body.attemptId);
    expect(view.operations.discrepancyReasons).toEqual(["TICKETING_UNKNOWN"]);
    expect(view.operations.queues).toEqual(["paid-not-ticketed", "discrepancy"]);
    expect(view.actions).toContain("reconcile-ticketing");
    expect(view.actions).not.toContain("issue-ticket");

    const reconciled = await ctx.support(
      "POST", `/api/v1/support/orders/${order.orderId}/ticketing/reconcile`,
      AGENT1_TOKEN, { attemptId: issued.body.attemptId });
    expect(reconciled.status).toBe(200);
    expect(reconciled.body.status).toBe("FAILED");

    view = await detail(order.orderId);
    expect(view.operations.ticketing.state).toBe("failed");
    expect(view.operations.ticketing.attemptId).toBeUndefined();
    expect(view.operations.discrepancyReasons).toEqual(["TICKETING_FAILED"]);
    expect(view.actions).toContain("issue-ticket");
    expect(view.actions).not.toContain("reconcile-ticketing");
    provider.scenario = "success";
  });

  it("duplicate collection: DUPLICATE_PAYMENT, refund and issue name different transactions", async () => {
    const { order, tx } = await heldOrder(store, ctx);
    // Follow-up #123 blocks opening a second session after PAID via
    // the API, so a duplicate collection can now only arrive as
    // legacy/pre-#123 data (or a late payment) — inject that second
    // PAID row directly; the queue must still detect it.
    const first = store.paymentTransactionsFor(order.orderId)[0];
    const second = {
      ...first,
      paymentTransactionId: randomUUID(),
      gatewayTransactionId: `fake-gw-060-dup-${randomUUID()}`,
      createdAt: new Date(Date.parse(first.createdAt) + MIN).toISOString(),
    };
    (store as any).paymentTransactions.push(second);

    const view = await detail(order.orderId);
    expect(view.operations.discrepancyReasons).toEqual(["DUPLICATE_PAYMENT"]);
    expect(view.operations.payment.paidAmountVnd).toBe(tx.amountVnd * 2);
    // Refund recording targets the latest collected transaction; the
    // issuance still names the first clean PAID one.
    expect(view.operations.payment.paymentTransactionId)
      .toBe(second.paymentTransactionId);
    expect(view.operations.ticketing.paymentTransactionId)
      .toBe(tx.paymentTransactionId);
    expect(view.actions).toContain("record-refund");
    expect(view.actions).toContain("issue-ticket");
  });

  it("queue validation: unknown queue / unknown param 400; audit records criterion types only", async () => {
    expect((await ctx.support(
      "GET", "/api/v1/support/orders?queue=everything", AGENT1_TOKEN)).status)
      .toBe(400);
    expect((await ctx.support(
      "GET", "/api/v1/support/orders?queue=discrepancy&email=a@example.com",
      AGENT1_TOKEN)).status).toBe(400);
    expect((await ctx.support(
      "GET", "/api/v1/support/orders?queue=", AGENT1_TOKEN)).status).toBe(400);
    const before = store.supportAuditLog().filter((e) => e.action === "SEARCH").length;
    const ok = await ctx.support(
      "GET", "/api/v1/support/orders?queue=discrepancy&assignee=unassigned",
      AGENT1_TOKEN);
    expect(ok.status).toBe(200);
    const searches = store.supportAuditLog().filter((e) => e.action === "SEARCH");
    expect(searches.length).toBe(before + 1);
    expect(searches[searches.length - 1].detail.criteria)
      .toEqual(["assignee", "queue"]);
  });

  it("fake modes off: operations still visible, no ops actions/ids, write endpoints 404", async () => {
    const { order, tx } = await heldOrder(store, ctx);
    const res = await offCtx.support(
      "GET", `/api/v1/support/orders/${order.orderId}`, AGENT1_TOKEN);
    expect(res.status).toBe(200);
    expect(res.body.operations.queues).toEqual(["paid-not-ticketed"]);
    expect(res.body.operations.payment.state).toBe("paid");
    expect(res.body.operations.payment.paymentTransactionId).toBeUndefined();
    expect(res.body.operations.ticketing.paymentTransactionId).toBeUndefined();
    expect(res.body.actions).toEqual(["claim", "note", "sync", "release"]);

    const refund = await offCtx.support(
      "POST", `/api/v1/support/orders/${order.orderId}/payment-refunds`,
      AGENT1_TOKEN,
      {
        paymentTransactionId: tx.paymentTransactionId, amountVnd: 1000,
        reason: "OTHER", evidenceRef: "EV-060-OFF",
      },
      { "Idempotency-Key": "ota060-off-refund" });
    expect(refund.status).toBe(404);
    const issue = await offCtx.support(
      "POST", `/api/v1/support/orders/${order.orderId}/ticketing`,
      AGENT1_TOKEN,
      { paymentTransactionId: tx.paymentTransactionId },
      { "Idempotency-Key": "ota060-off-issue" });
    expect(issue.status).toBe(404);
    const reconcile = await offCtx.support(
      "POST", `/api/v1/support/orders/${order.orderId}/ticketing/reconcile`,
      AGENT1_TOKEN, {});
    expect(reconcile.status).toBe(404);
    expect(store.paymentRefundsFor(order.orderId)).toHaveLength(0);
    expect(store.ticketingAttemptsFor(order.orderId)).toHaveLength(0);
  });

  it("queue classification runs before the 50-row limit", async () => {
    const { order, record } = await heldOrder(store, ctx);
    // 55 newer unpaid orders would fill the first page of a naive
    // post-limit filter; the older paid order must still be found.
    const orders = (store as any).orders as Map<string, any>;
    for (let i = 0; i < 55; i++) {
      const id = randomUUID();
      orders.set(id, {
        ...record,
        orderId: id,
        orderCode: `OTA-FILLER${i}`,
        createdAt: new Date(Date.now() + (i + 1) * MIN).toISOString(),
      });
    }
    const ids = await queueIds("queue=paid-not-ticketed&assignee=unassigned");
    expect(ids).toContain(order.orderId);
    expect(ids.some((id) => id !== order.orderId &&
      orders.get(id)?.orderCode?.startsWith("OTA-FILLER"))).toBe(false);
  });
});
