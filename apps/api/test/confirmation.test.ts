/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * OTA-059 (#60): server-derived confirmation summary on the owning
 * session order view + the OTP lookup view. Stages distinguish
 * money received / ticketing in progress / ticketed (masked
 * documents per leg x passenger) / refund in progress. No public
 * itinerary link, redirect, gateway reference, refund evidence or
 * staff id ever rides along. Fake gateway/provider/data only.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import {
  signPaymentIpn, type PaymentIpnSignedPayload,
} from "../src/payment-gateway.js";
import { InMemoryStore } from "../src/store.js";
import { DEFAULT_SYSTEM_CONFIG } from "@ota/contracts";
import { FakeTicketingProvider } from "../src/ticketing.js";

const MIN = 60_000;
const MERCHANT = "fake-merchant-059";
const SECRET = "fake-ipn-secret-059-test-only";
const AGENT_TOKEN = "fake-agent-token-059";
const STAFF_ENV = `agent1:support:${AGENT_TOKEN}`;

const servers: Server[] = [];
let savedStaffEnv: string | undefined;
afterAll(() => {
  servers.forEach((s) => s.close());
  if (savedStaffEnv === undefined) delete process.env.SUPPORT_STAFF;
  else process.env.SUPPORT_STAFF = savedStaffEnv;
});

const sent: { challengeId: string; otp: string }[] = [];

async function start(store: InMemoryStore, provider: FakeTicketingProvider) {
  const server = createApp(store, undefined, {
    paymentGatewayMode: "fake",
    paymentGatewayIpn: { merchantId: MERCHANT, secret: SECRET },
    ticketingMode: "fake",
    ticketingProvider: provider,
    otpSender: { async send(input) { sent.push(input); } },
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
  const support = async (
    path: string, body: unknown, headers: Record<string, string> = {},
  ) => {
    const r = await fetch(`${base}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${AGENT_TOKEN}`, ...headers,
      },
      body: JSON.stringify(body),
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
  return { newClient, support, ipn };
}

const futureDate = () =>
  new Date(Date.now() + 14 * 24 * 3600_000).toISOString().slice(0, 10);

let gatewayRefSeq = 0;
/** HELD order through the real HTTP flow; pay=false leaves the
 *  transaction OPEN (awaiting-payment). Worker outcome simulated
 *  on the in-memory record, like the OTA-056/058 tests. */
async function heldOrder(
  store: InMemoryStore,
  ctx: Awaited<ReturnType<typeof start>>,
  opts: { adults?: number; roundTrip?: boolean; pay?: boolean } = {},
) {
  const adults = opts.adults ?? 1;
  const client = await ctx.newClient();
  const created = await client.call("POST", "/api/v1/flight-searches", {
    origin: "HAN", destination: "SGN", departureDate: futureDate(),
    passengers: { adults, children: 0, infants: 0 }, scenario: "success",
  });
  const search = await client.call("GET", `/api/v1/flight-searches/${created.body.searchId}`);
  const offer = search.body.offers[0];
  const quote = await client.call("POST", "/api/v1/flight-quotes", {
    searchId: created.body.searchId, offerId: offer.offerId,
    packageId: offer.farePackages[0].packageId,
  });
  const passengers = Array.from({ length: adults }, (_, i) => ({
    type: "ADT", firstName: `Van ${String.fromCharCode(65 + i)}`,
    lastName: "Nguyen", dateOfBirth: "1990-01-01",
  }));
  const order = await client.call("POST", "/api/v1/orders", {
    quoteId: quote.body.quoteId, passengers,
    contact: { name: "Nguyen Van A", email: "a@example.com", phone: "0901234567" },
    acceptedTerms: true,
  }, { "Idempotency-Key": `ota059-${Math.random()}` });
  expect(order.status).toBe(201);
  // Fresh order: confirmation present from creation, nothing paid.
  expect(order.body.confirmation).toMatchObject({
    stage: "awaiting-payment", payment: null,
    refundedTotalVnd: 0, ticketingStatus: "not-started", documents: [],
  });
  const record = await store.getOrder(order.body.orderId, client.sessionId);
  record!.status = "HELD";
  record!.holdUntil = new Date(Date.now() + 60 * MIN).toISOString();
  record!.payBy = record!.holdUntil;
  record!.pnr = "FAKEPN";
  record!.holdCode = "FAKEPN";
  const leg = (direction: "outbound" | "return") => ({
    direction, status: "HELD" as const,
    pnr: direction === "outbound" ? "FAKEPN" : "FAKEPR",
    passengerCount: adults, departureAt: record!.offer.departureAt ?? null,
    previousDepartureAt: null, scheduleChanged: false, reason: null,
  });
  record!.legs = opts.roundTrip ? [leg("outbound"), leg("return")] : [leg("outbound")];
  const tx = await client.call(
    "POST", `/api/v1/orders/${order.body.orderId}/payment-transactions`, {});
  expect(tx.status).toBe(201);
  if (opts.pay !== false) {
    const payload: PaymentIpnSignedPayload = {
      merchantId: MERCHANT,
      paymentTransactionId: tx.body.paymentTransactionId,
      gatewayTransactionId: `fake-gw-059-${++gatewayRefSeq}`,
      amountVnd: tx.body.amountVnd, currency: "VND", status: "PAID",
    };
    const paid = await ctx.ipn({
      ...payload, signature: signPaymentIpn(payload, SECRET),
    });
    expect(paid.status).toBe(200);
  }
  const getOrder = async () => {
    const res = await client.call("GET", `/api/v1/orders/${order.body.orderId}`);
    expect(res.status).toBe(200);
    return res.body;
  };
  return { client, order: order.body, record: record!, tx: tx.body, getOrder };
}

const LEAKS = [
  "redirectUrl", "gatewayTransactionId", "paymentTransactionId",
  "evidenceRef", "recordedBy", "attemptId", "itinerary", "token",
];
function expectNoLeaks(confirmation: unknown) {
  const text = JSON.stringify(confirmation);
  for (const leak of LEAKS) expect(text).not.toContain(leak);
}

describe("OTA-059 confirmation summary (#60)", () => {
  let store: InMemoryStore;
  let provider: FakeTicketingProvider;
  let ctx: Awaited<ReturnType<typeof start>>;
  beforeAll(async () => {
    savedStaffEnv = process.env.SUPPORT_STAFF;
    process.env.SUPPORT_STAFF = STAFF_ENV;
    store = new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } });
    provider = new FakeTicketingProvider("success");
    ctx = await start(store, provider);
  });

  const claim = async (orderId: string) => {
    const res = await ctx.support(`/api/v1/support/orders/${orderId}/claim`, {});
    expect(res.status).toBe(200);
  };

  it("awaiting-payment -> payment-received, minimised payment", async () => {
    const unpaid = await heldOrder(store, ctx, { pay: false });
    const before = await unpaid.getOrder();
    expect(before.confirmation.stage).toBe("awaiting-payment");
    expect(before.confirmation.payment).toMatchObject({ status: "OPEN" });
    expect(before.confirmation.documents).toEqual([]);
    expectNoLeaks(before.confirmation);

    const paidOrder = await heldOrder(store, ctx);
    const after = await paidOrder.getOrder();
    expect(after.confirmation).toMatchObject({
      stage: "payment-received",
      refundedTotalVnd: 0, ticketingStatus: "not-started", documents: [],
    });
    expect(after.confirmation.payment).toMatchObject({
      status: "PAID", amountVnd: paidOrder.tx.amountVnd,
    });
    expectNoLeaks(after.confirmation);
    // Wrong session: same 404 as the order itself, nothing leaked.
    const stranger = await ctx.newClient();
    const denied = await stranger.call(
      "GET", `/api/v1/orders/${paidOrder.order.orderId}`);
    expect(denied.status).toBe(404);
  });

  it("#171 provider QR paid HELD (no gateway tx) reads payment-received", async () => {
    const qr = await heldOrder(store, ctx, { pay: false });
    qr.record.providerPaymentStatus = "PENDING_PAYMENT";
    expect((await qr.getOrder()).confirmation.stage).toBe("awaiting-payment");
    qr.record.providerPaymentStatus = "PAID";
    const view = await qr.getOrder();
    expect(view.providerPaymentStatus).toBe("PAID");
    expect(view.confirmation.stage).toBe("payment-received");
    expect(view.nextStep).toContain("không thanh toán lại");
    expect(view.nextStep).not.toContain("chưa thu tiền");
    expectNoLeaks(view.confirmation);
    // QA #318: recorded provider payment without a confirmed hold
    // must not fall back to awaiting-payment ("chưa ghi nhận").
    qr.record.pnr = null;
    expect((await qr.getOrder()).confirmation.stage)
      .toBe("payment-received");
    qr.record.status = "AWAITING_PAYMENT";
    const awaiting = await qr.getOrder();
    expect(awaiting.confirmation.stage).toBe("payment-received");
    expect(awaiting.nextStep).toContain("KHÔNG thanh toán lại");
    for (const status of ["UNKNOWN", "EXPIRED"] as const) {
      qr.record.status = status;
      const view2 = await qr.getOrder();
      expect(view2.confirmation.stage, status)
        .toBe("late-payment-support");
      expect(view2.nextStep, status).toContain("KHÔNG thanh toán lại");
      expectNoLeaks(view2.confirmation);
    }
  });

  it("ticketing in progress (UNKNOWN) is not ticketed, no documents", async () => {
    provider.scenario = "timeout-issued";
    const { order, tx, getOrder } = await heldOrder(store, ctx, { adults: 2 });
    await claim(order.orderId);
    const issued = await ctx.support(
      `/api/v1/support/orders/${order.orderId}/ticketing`,
      { paymentTransactionId: tx.paymentTransactionId },
      { "Idempotency-Key": "ota059-unknown-1" });
    expect(issued.body.status).toBe("UNKNOWN");
    const view = await getOrder();
    expect(view.status).toBe("HELD");
    expect(view.confirmation).toMatchObject({
      stage: "ticketing", ticketingStatus: "unknown", documents: [],
    });
    expectNoLeaks(view.confirmation);
  });

  it("ticketed: masked documents for every passenger x leg, lookup too", async () => {
    provider.scenario = "success";
    const { order, tx, getOrder } =
      await heldOrder(store, ctx, { adults: 2, roundTrip: true });
    await claim(order.orderId);
    const issued = await ctx.support(
      `/api/v1/support/orders/${order.orderId}/ticketing`,
      { paymentTransactionId: tx.paymentTransactionId },
      { "Idempotency-Key": "ota059-ticketed-1" });
    expect(issued.body.status).toBe("TICKETED");
    const view = await getOrder();
    expect(view.status).toBe("TICKETED");
    expect(view.confirmation.stage).toBe("ticketed");
    expect(view.confirmation.ticketingStatus).toBe("ticketed");
    expect(view.confirmation.documents).toHaveLength(4);
    const keys = view.confirmation.documents
      .map((d: any) => `${d.direction}:${d.passengerIndex}`).sort();
    expect(keys).toEqual([
      "outbound:0", "outbound:1", "return:0", "return:1",
    ]);
    for (const doc of view.confirmation.documents) {
      expect(doc.documentMasked).toMatch(/^\*\*\*\d{4}$/);
      expect(doc.status).toBe("ISSUED");
    }
    expectNoLeaks(view.confirmation);

    // OTP lookup (other device): same summary, read-only, no link.
    const device = await ctx.newClient();
    const challenge = await device.call("POST", "/api/v1/order-lookup/challenges", {
      code: order.orderCode, contact: "a@example.com",
    });
    expect(challenge.status).toBe(202);
    const verified = await device.call("POST", "/api/v1/order-lookup/verify", {
      challengeId: challenge.body.challengeId, otp: sent[sent.length - 1].otp,
    });
    expect(verified.status).toBe(200);
    const lookup = await device.call("GET", "/api/v1/order-lookup/order", undefined,
      { "x-lookup-grant": verified.body.grant });
    expect(lookup.status).toBe(200);
    expect(lookup.body.confirmation.stage).toBe("ticketed");
    expect(lookup.body.confirmation.documents).toHaveLength(4);
    expect(lookup.body.paymentStatus).toMatchObject({ status: "PAID" });
    expect(lookup.body.actions).toEqual([]);
    expectNoLeaks(lookup.body.confirmation);
  });

  it("partial refund -> refund-processing, full -> refunded", async () => {
    const { order, tx, getOrder } = await heldOrder(store, ctx);
    await claim(order.orderId);
    const refund = (amountVnd: number, key: string) => ctx.support(
      `/api/v1/support/orders/${order.orderId}/payment-refunds`,
      {
        paymentTransactionId: tx.paymentTransactionId,
        amountVnd, reason: "CUSTOMER_REQUEST", evidenceRef: "EV-059-1",
      },
      { "Idempotency-Key": key });
    const partialAmount = Math.floor(tx.amountVnd / 3);
    expect((await refund(partialAmount, "ota059-refund-1")).status).toBe(201);
    const partial = await getOrder();
    // Transaction still PAID — only the refund total tells the story.
    expect(partial.confirmation).toMatchObject({
      stage: "refund-processing", refundedTotalVnd: partialAmount,
    });
    expect(partial.confirmation.payment.status).toBe("PAID");
    expect(partial.confirmation.documents).toEqual([]);
    expectNoLeaks(partial.confirmation);

    expect((await refund(tx.amountVnd - partialAmount, "ota059-refund-2")).status)
      .toBe(201);
    const full = await getOrder();
    expect(full.confirmation).toMatchObject({
      stage: "refunded", refundedTotalVnd: tx.amountVnd,
    });
    expect(full.confirmation.payment.status).toBe("REFUNDED");
    expect(full.confirmation.documents).toEqual([]);
    expectNoLeaks(full.confirmation);
  });

  it("#423 refund after ticketing keeps masked documents for reference", async () => {
    provider.scenario = "success";
    const { order, tx, record, getOrder } = await heldOrder(store, ctx);
    await claim(order.orderId);
    const issued = await ctx.support(
      `/api/v1/support/orders/${order.orderId}/ticketing`,
      { paymentTransactionId: tx.paymentTransactionId },
      { "Idempotency-Key": "ota423-ticketed-1" });
    expect(issued.body.status).toBe("TICKETED");
    const ticketed = await getOrder();
    expect(ticketed.confirmation.stage).toBe("ticketed");
    expect(ticketed.confirmation.documents).toHaveLength(1);

    // Gateway refunds are blocked after ticketing; the recorded
    // refund that can follow an issued ticket is the manual agency
    // rail (#349) — provider money recorded on the order.
    record.providerPaymentStatus = "PAID";
    // Model the provider-collected rail: no gateway money was ever
    // collected for this order (the fake ticketing above needed a
    // PAID transaction to issue; the agency rail has none).
    (store as any).paymentTransactions =
      (store as any).paymentTransactions.filter(
        (t: any) => t.orderId !== order.orderId);
    const agencyHeldVnd =
      ticketed.bookedTotalPriceVnd ?? ticketed.totalPriceVnd;
    const refund = (amountVnd: number, evidenceRef: string) => ctx.support(
      `/api/v1/support/orders/${order.orderId}/agency-refunds`,
      { outcome: "REFUNDED", amountVnd, evidenceRef });
    const partialAmount = Math.floor(agencyHeldVnd / 3);
    expect((await refund(partialAmount, "EV-423-1")).status).toBe(201);
    const partial = await getOrder();
    expect(partial.confirmation).toMatchObject({
      stage: "refund-processing", ticketingStatus: "ticketed",
      refundedTotalVnd: partialAmount,
    });
    expect(partial.confirmation.documents).toEqual(
      ticketed.confirmation.documents);
    expect(partial.confirmation.documents[0].documentMasked)
      .toMatch(/^\*\*\*\d{4}$/);
    expectNoLeaks(partial.confirmation);

    expect((await refund(agencyHeldVnd - partialAmount, "EV-423-2"))
      .status).toBe(201);
    const full = await getOrder();
    expect(full.confirmation).toMatchObject({
      stage: "refunded", ticketingStatus: "ticketed",
      refundedTotalVnd: agencyHeldVnd,
    });
    expect(full.confirmation.documents).toEqual(
      ticketed.confirmation.documents);
    expectNoLeaks(full.confirmation);
  });
});
