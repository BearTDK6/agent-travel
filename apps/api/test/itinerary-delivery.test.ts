/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * OTA-057 (#58): itinerary delivery + ticket notification (TC-38).
 *
 * A ticket email is queued exactly once per ticket version, in the
 * same unit of work that moves the order to TICKETED — never for a
 * paid-but-unticketed order. The signed itinerary link is minted
 * by the worker at send time (worker tests cover sending); here
 * the API side is covered: queueing/dedupe, payload hygiene, and
 * the token-authorised download (valid / expired / bad signature /
 * wrong version / not ticketed). Fake provider only, all
 * ids/secrets below are fake test values.
 */
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import {
  assertItineraryLinkConfigured,
  itineraryLinkSecret,
  itineraryLinkTtlMs,
  mintItineraryToken,
  verifyItineraryToken,
} from "../src/itinerary.js";
import { normalizeRoute } from "../src/observability.js";
import {
  signPaymentIpn,
  type PaymentIpnSignedPayload,
} from "../src/payment-gateway.js";
import { InMemoryStore, ticketIssuedDedupeKey } from "../src/store.js";
import { DEFAULT_SYSTEM_CONFIG } from "@ota/contracts";
import { FakeTicketingProvider } from "../src/ticketing.js";

const MIN = 60_000;
const MERCHANT = "fake-merchant-057";
const SECRET = "fake-ipn-secret-057-test-only";
const LINK_SECRET = "fake-itinerary-secret-057-test-only";
const LEAD_TOKEN = "fake-lead-token-057";
const AGENT1_TOKEN = "fake-agent1-token-057";
const STAFF_ENV =
  `lead1:support_lead:${LEAD_TOKEN},agent1:support:${AGENT1_TOKEN}`;

const servers: Server[] = [];
const savedEnv: Record<string, string | undefined> = {};
afterAll(() => {
  servers.forEach((s) => s.close());
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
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
  /** Bare GET with no session cookie — the link is the authority. */
  const bareGet = async (path: string) => {
    const r = await fetch(`${base}${path}`);
    return {
      status: r.status,
      headers: r.headers,
      body: await r.json().catch(() => null) as any,
    };
  };
  return { base, newClient, support, ipn, bareGet };
}

const futureDate = () =>
  new Date(Date.now() + 14 * 24 * 3600_000).toISOString().slice(0, 10);

let gatewayRefSeq = 0;
/** HELD order + PAID fake transaction, via the real HTTP flow
 *  (worker outcome simulated on the in-memory record, as in the
 *  OTA-056 tests). */
async function paidOrder(
  store: InMemoryStore,
  ctx: Awaited<ReturnType<typeof start>>,
  opts: { adults?: number; roundTrip?: boolean } = {},
) {
  const adults = opts.adults ?? 1;
  const client = await ctx.newClient();
  const created = await client.call("POST", "/api/v1/flight-searches", {
    origin: "HAN", destination: "SGN", departureDate: futureDate(),
    passengers: { adults, children: 0, infants: 0 }, scenario: "success",
  });
  expect(created.status).toBe(202);
  const search = await client.call("GET", `/api/v1/flight-searches/${created.body.searchId}`);
  const offer = search.body.offers[0];
  const quote = await client.call("POST", "/api/v1/flight-quotes", {
    searchId: created.body.searchId, offerId: offer.offerId,
    packageId: offer.farePackages[0].packageId,
  });
  expect(quote.status).toBe(201);
  const passengers = Array.from({ length: adults }, (_, i) => ({
    type: "ADT", firstName: `Van ${String.fromCharCode(65 + i)}`,
    lastName: "Nguyen", dateOfBirth: "1990-01-01",
  }));
  const order = await client.call("POST", "/api/v1/orders", {
    quoteId: quote.body.quoteId,
    passengers,
    contact: { name: "Nguyen Van A", email: "a@example.com", phone: "0901234567" },
    acceptedTerms: true,
  }, { "Idempotency-Key": `ota057-${Math.random()}` });
  expect(order.status).toBe(201);
  const record = await store.getOrder(order.body.orderId, client.sessionId);
  expect(record).not.toBeNull();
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
  record!.legs = opts.roundTrip
    ? [leg("outbound"), leg("return")]
    : [leg("outbound")];
  const tx = await client.call(
    "POST", `/api/v1/orders/${order.body.orderId}/payment-transactions`, {});
  expect(tx.status).toBe(201);
  const payload: PaymentIpnSignedPayload = {
    merchantId: MERCHANT,
    paymentTransactionId: tx.body.paymentTransactionId,
    gatewayTransactionId: `fake-gw-057-${++gatewayRefSeq}`,
    amountVnd: tx.body.amountVnd,
    currency: "VND",
    status: "PAID",
  };
  const paid = await ctx.ipn({
    ...payload, signature: signPaymentIpn(payload, SECRET),
  });
  expect(paid.status).toBe(200);
  expect(store.paymentTransactionsFor(order.body.orderId)[0].status)
    .toBe("PAID");
  return { client, order: order.body, record: record!, tx: tx.body };
}

describe("OTA-057 itinerary delivery (#58, TC-38)", () => {
  let store: InMemoryStore;
  let provider: FakeTicketingProvider;
  let ctx: Awaited<ReturnType<typeof start>>;
  beforeAll(async () => {
    for (const key of ["SUPPORT_STAFF", "ITINERARY_LINK_SECRET"]) {
      savedEnv[key] = process.env[key];
    }
    process.env.SUPPORT_STAFF = STAFF_ENV;
    process.env.ITINERARY_LINK_SECRET = LINK_SECRET;
    store = new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } });
    provider = new FakeTicketingProvider("success");
    ctx = await start(store, {
      paymentGatewayMode: "fake",
      paymentGatewayIpn: { merchantId: MERCHANT, secret: SECRET },
      ticketingMode: "fake",
      ticketingProvider: provider,
    });
  });

  const claim = async (orderId: string) => {
    const res = await ctx.support(
      "POST", `/api/v1/support/orders/${orderId}/claim`, AGENT1_TOKEN, {});
    expect(res.status).toBe(200);
  };
  const issue = (orderId: string, txId: string, key: string) =>
    ctx.support("POST", `/api/v1/support/orders/${orderId}/ticketing`,
      AGENT1_TOKEN, { paymentTransactionId: txId },
      { "Idempotency-Key": key });
  const reconcile = (orderId: string) =>
    ctx.support("POST",
      `/api/v1/support/orders/${orderId}/ticketing/reconcile`,
      AGENT1_TOKEN, {});
  const tokenFor = (orderId: string, attemptId: string, ttlMs = 72 * 3600_000) =>
    mintItineraryToken({
      orderId, attemptId,
      expiresAt: new Date(Date.now() + ttlMs).toISOString(),
    });

  it("paid but unticketed queues no ticket email; TICKETED queues exactly one per version", async () => {
    provider.scenario = "timeout-issued";
    const { order, record, tx } = await paidOrder(store, ctx, { adults: 2 });
    // PAID + HELD, no ticket yet: no ticket email (TC-38).
    expect(record.status).toBe("HELD");
    expect(store.ticketNotificationsFor(order.orderId)).toHaveLength(0);
    await claim(order.orderId);
    const res = await issue(order.orderId, tx.paymentTransactionId, "ota057-q-1");
    expect(res.status).toBe(202);
    expect(res.body.status).toBe("UNKNOWN");
    // Outcome unproven: still no ticket email.
    expect(store.ticketNotificationsFor(order.orderId)).toHaveLength(0);
    const rec = await reconcile(order.orderId);
    expect(rec.body.status).toBe("TICKETED");
    const queued = store.ticketNotificationsFor(order.orderId);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      kind: "TICKET_ISSUED",
      channel: "email",
      status: "PENDING",
      dedupeKey: ticketIssuedDedupeKey(order.orderId, rec.body.attemptId),
    });
    expect(queued[0].payload).toMatchObject({
      route: "HAN → SGN",
      attemptId: rec.body.attemptId,
      holdUntil: null,
    });
    expect(queued[0].payload.documentsMasked).toHaveLength(2);
    for (const masked of queued[0].payload.documentsMasked) {
      expect(masked).toMatch(/^\*\*\*\d{4}$/);
    }
    // Payload hygiene: no contact, no PNR, no full document
    // number, no raw link token (it does not exist until send).
    const payloadJson = JSON.stringify(queued[0].payload);
    expect(payloadJson).not.toContain("a@example.com");
    expect(payloadJson).not.toContain("0901234567");
    expect(payloadJson).not.toContain("FAKEPN");
    expect(payloadJson).not.toMatch(/\d{13}/);
    expect(payloadJson).not.toContain("v1.");
    expect(payloadJson).not.toContain("itinerary");
    // Replay + reconcile-duplicate + store-level duplicate
    // completion: still exactly one row for this version.
    const replay = await issue(order.orderId, tx.paymentTransactionId, "ota057-q-1");
    expect(replay.body).toMatchObject({ status: "TICKETED", duplicate: true });
    const recAgain = await reconcile(order.orderId);
    expect(recAgain.body).toMatchObject({ status: "TICKETED", duplicate: true });
    await store.completeTicketing({
      orderId: order.orderId, staffId: "agent1", role: "support",
      attemptId: rec.body.attemptId, documents: [],
      source: "RECONCILE", nowIso: new Date().toISOString(),
    });
    expect(store.ticketNotificationsFor(order.orderId)).toHaveLength(1);
  });

  it("provider rejection queues nothing; the successful retry queues one", async () => {
    provider.scenario = "rejected";
    const { order, tx } = await paidOrder(store, ctx);
    await claim(order.orderId);
    const res = await issue(order.orderId, tx.paymentTransactionId, "ota057-rj-1");
    expect(res.body.status).toBe("FAILED");
    expect(store.ticketNotificationsFor(order.orderId)).toHaveLength(0);
    provider.scenario = "success";
    const retry = await issue(order.orderId, tx.paymentTransactionId, "ota057-rj-2");
    expect(retry.body.status).toBe("TICKETED");
    const queued = store.ticketNotificationsFor(order.orderId);
    expect(queued).toHaveLength(1);
    expect(queued[0].payload.attemptId).toBe(retry.body.attemptId);
  });

  it("valid link downloads the masked itinerary without a session", async () => {
    provider.scenario = "success";
    const { order, tx } = await paidOrder(store, ctx,
      { adults: 2, roundTrip: true });
    await claim(order.orderId);
    const res = await issue(order.orderId, tx.paymentTransactionId, "ota057-dl-1");
    expect(res.body.status).toBe("TICKETED");
    const token = tokenFor(order.orderId, res.body.attemptId);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const got = await ctx.bareGet(`/api/v1/itinerary/${token}`);
      expect(got.status).toBe(200);
      expect(got.headers.get("cache-control")).toContain("no-store");
      expect(got.headers.get("referrer-policy")).toBe("no-referrer");
      expect(got.body).toMatchObject({
        status: "TICKETED",
        currency: "VND",
        brandName: "Muse Travel",
      });
      expect(got.body.orderCodeMasked).toMatch(/^OTA•••/);
      expect(got.body.passengers).toHaveLength(2);
      expect(got.body.passengers[0].nameMasked).toMatch(/^[A-Z]\*\*\*/);
      expect(got.body.legs).toHaveLength(2);
      for (const leg of got.body.legs) {
        expect(leg.pnrMasked).toMatch(/^[A-Z]\*\*\*[A-Z]$/);
        expect(leg.documents).toHaveLength(2);
        for (const doc of leg.documents) {
          expect(doc.documentMasked).toMatch(/^\*\*\*\d{4}$/);
          expect(doc.status).toBe("ISSUED");
        }
      }
      expect(got.body.legs[0]).toMatchObject({
        direction: "outbound", origin: "HAN", destination: "SGN",
      });
      expect(got.body.legs[1]).toMatchObject({
        direction: "return", origin: "SGN", destination: "HAN",
        flightNumber: null,
      });
      // Nothing identifying beyond the masked ticket itself.
      const json = JSON.stringify(got.body);
      expect(json).not.toContain("a@example.com");
      expect(json).not.toContain("0901234567");
      expect(json).not.toContain("1990-01-01");
      expect(json).not.toContain("FAKEPN");
      expect(json).not.toContain("FAKEPR");
      expect(json).not.toContain("Nguyen");
      expect(json).not.toMatch(/\d{13}/);
      // The raw token never reaches the access log.
      await new Promise((r) => setTimeout(r, 50));
      const logged = logSpy.mock.calls.map((c) => c.join(" ")).join("\n");
      expect(logged).not.toContain(token);
      expect(logged).not.toContain(token.split(".")[4]);
    } finally {
      logSpy.mockRestore();
    }
  });

  it("#347: provider-QR ticket itinerary shows manual agency cancel/refund notice; gateway-only does not", async () => {
    provider.scenario = "success";
    // Provider QR collected the money (PAID-like status recorded).
    const qr = await paidOrder(store, ctx);
    qr.record.providerPaymentStatus = "PAYMENT_COMPLETED";
    await claim(qr.order.orderId);
    const qrIssued = await issue(
      qr.order.orderId, qr.tx.paymentTransactionId, "ota171-itin-qr-1");
    expect(qrIssued.body.status).toBe("TICKETED");
    const qrGot = await ctx.bareGet(
      `/api/v1/itinerary/${tokenFor(qr.order.orderId, qrIssued.body.attemptId)}`);
    expect(qrGot.status).toBe(200);
    expect(qrGot.body.cancelRefundNotice).toContain("hãng/agency giữ");
    expect(qrGot.body.cancelRefundNotice).toContain("thủ công qua agency");
    expect(qrGot.body.cancelRefundNotice)
      .toContain("không cam kết trước số tiền/thời gian hoàn");
    expect(qrGot.body.cancelRefundNotice)
      .toContain(qrGot.body.supportChannelLabel);
    // #353: no recorded agency refund yet.
    expect(qrGot.body.agencyRefundedTotalVnd).toBe(0);
    expect(qrGot.body.agencyRefundNotice).toBeNull();
    // #351: a partial recorded agency refund keeps the notice (the
    // remainder is still manual); once recorded REFUNDED notes cover
    // the agency-held sum it disappears, evidenceRef never leaks.
    const heldVnd = qr.record.bookedTotalPriceVnd ??
      qr.record.totalPriceVnd;
    const partialVnd = Math.floor(heldVnd / 2);
    await store.supportAddNote(
      qr.order.orderId, "agent1", "support",
      `[agency-refund] outcome=REFUNDED amountVnd=${partialVnd} ` +
        "evidenceRef=AG-351-PART");
    const partialGot = await ctx.bareGet(
      `/api/v1/itinerary/${tokenFor(qr.order.orderId, qrIssued.body.attemptId)}`);
    expect(partialGot.body.cancelRefundNotice)
      .toContain("thủ công qua agency");
    // #353: partial recorded refund is visible with its amount.
    expect(partialGot.body.agencyRefundedTotalVnd).toBe(partialVnd);
    expect(partialGot.body.agencyRefundNotice)
      .toContain("đã ghi nhận hoàn thủ công");
    expect(partialGot.body.agencyRefundNotice)
      .toContain(partialVnd.toLocaleString("vi-VN"));
    expect(partialGot.body.agencyRefundNotice)
      .toContain("phần còn lại");
    // #411: partial recorded refund must warn not to rely on this
    // itinerary for travel until support confirms (mirrors #405/
    // #409), and must not invite booking a new trip yet.
    expect(partialGot.body.agencyRefundNotice)
      .toContain("chưa dựa vào hành trình này để làm thủ tục bay");
    expect(partialGot.body.agencyRefundNotice)
      .toContain("tới khi bộ phận hỗ trợ xác nhận");
    // #427: partial keeps the do-not-rebook guard (mirrors the
    // gateway branch #425 / banner #363 / panel #421).
    expect(partialGot.body.agencyRefundNotice)
      .toContain("chưa đặt lại");
    expect(partialGot.body.agencyRefundNotice)
      .not.toContain("đặt chuyến mới");
    expect(JSON.stringify(partialGot.body)).not.toContain("AG-351");
    await store.supportAddNote(
      qr.order.orderId, "agent1", "support",
      "[agency-refund] outcome=REFUNDED " +
        `amountVnd=${heldVnd - partialVnd} evidenceRef=AG-351-FULL`);
    const refundedGot = await ctx.bareGet(
      `/api/v1/itinerary/${tokenFor(qr.order.orderId, qrIssued.body.attemptId)}`);
    expect(refundedGot.status).toBe(200);
    expect(refundedGot.body.cancelRefundNotice).toBeNull();
    // #353: full recorded refund replaces the vanished notice —
    // the old link must not read as a still-usable ticket.
    expect(refundedGot.body.agencyRefundedTotalVnd).toBe(heldVnd);
    expect(refundedGot.body.agencyRefundNotice)
      .toContain("hoàn thủ công đủ");
    expect(refundedGot.body.agencyRefundNotice)
      .toContain(heldVnd.toLocaleString("vi-VN"));
    expect(refundedGot.body.agencyRefundNotice)
      .toContain("không dựa vào hành trình này để làm thủ tục bay");
    // #411: full recorded refund says a new trip may be booked
    // (mirrors #395/#397), without inviting cancel/refund again.
    expect(refundedGot.body.agencyRefundNotice)
      .toContain("đặt chuyến mới");
    expect(refundedGot.body.agencyRefundNotice)
      .not.toContain("hủy/hoàn");
    expect(JSON.stringify(refundedGot.body)).not.toContain("AG-351");
    // Gateway-recorded money alone: never claim the agency holds it.
    const gw = await paidOrder(store, ctx);
    expect(gw.record.providerPaymentStatus ?? null).toBeNull();
    await claim(gw.order.orderId);
    const gwIssued = await issue(
      gw.order.orderId, gw.tx.paymentTransactionId, "ota171-itin-gw-1");
    expect(gwIssued.body.status).toBe("TICKETED");
    const gwGot = await ctx.bareGet(
      `/api/v1/itinerary/${tokenFor(gw.order.orderId, gwIssued.body.attemptId)}`);
    expect(gwGot.status).toBe(200);
    expect(gwGot.body.cancelRefundNotice).toBeNull();
    expect(gwGot.body.agencyRefundedTotalVnd).toBe(0);
    expect(gwGot.body.agencyRefundNotice).toBeNull();
    // #425: no recorded gateway refund yet.
    expect(gwGot.body.gatewayRefundedTotalVnd).toBe(0);
    expect(gwGot.body.gatewayRefundNotice).toBeNull();
    // #425: a recorded gateway refund (partial, then full) must
    // reach this signed link — masked PNR/documents alone must
    // not read as a still-flyable ticket. Channel stays gateway/
    // bank, never agency; evidenceRef never leaks.
    const gwPaidVnd = gw.tx.amountVnd;
    const gwPartialVnd = Math.floor(gwPaidVnd / 2);
    // OTA-056 blocks recording a gateway refund on a TICKETED
    // order through the API, so seed the recorded fact directly
    // (e.g. a duplicate-collection refund reconciled by support):
    // the payload must still follow it, never the bare ticket.
    const seedRefund = (amountVnd: number, key: string) => {
      (store as any).paymentRefunds.push({
        refundId: randomUUID(),
        paymentTransactionId: gw.tx.paymentTransactionId,
        orderId: gw.order.orderId, amountVnd, currency: "VND",
        reason: "OTHER", evidenceRef: `EV-425-${key}`,
        recordedBy: "agent1", createdAt: new Date().toISOString(),
        idempotencyKey: `ota425-${key}`,
      });
    };
    seedRefund(gwPartialVnd, "part");
    const gwPartialGot = await ctx.bareGet(
      `/api/v1/itinerary/${tokenFor(gw.order.orderId, gwIssued.body.attemptId)}`);
    expect(gwPartialGot.body.gatewayRefundedTotalVnd).toBe(gwPartialVnd);
    expect(gwPartialGot.body.gatewayRefundNotice)
      .toContain("cổng thanh toán");
    expect(gwPartialGot.body.gatewayRefundNotice)
      .toContain(gwPartialVnd.toLocaleString("vi-VN"));
    expect(gwPartialGot.body.gatewayRefundNotice)
      .toContain("chưa dựa vào hành trình này để làm thủ tục bay");
    expect(gwPartialGot.body.gatewayRefundNotice)
      .toContain("chưa đặt lại");
    expect(gwPartialGot.body.gatewayRefundNotice)
      .not.toContain("agency");
    expect(gwPartialGot.body.agencyRefundNotice).toBeNull();
    expect(JSON.stringify(gwPartialGot.body)).not.toContain("EV-425");
    seedRefund(gwPaidVnd - gwPartialVnd, "full");
    const gwRefundedGot = await ctx.bareGet(
      `/api/v1/itinerary/${tokenFor(gw.order.orderId, gwIssued.body.attemptId)}`);
    expect(gwRefundedGot.body.gatewayRefundedTotalVnd).toBe(gwPaidVnd);
    expect(gwRefundedGot.body.gatewayRefundNotice)
      .toContain("ghi nhận hoàn đủ");
    expect(gwRefundedGot.body.gatewayRefundNotice)
      .toContain("không dựa vào hành trình này để làm thủ tục bay");
    expect(gwRefundedGot.body.gatewayRefundNotice)
      .toContain("đặt chuyến mới");
    expect(gwRefundedGot.body.gatewayRefundNotice)
      .not.toContain("agency");
    expect(JSON.stringify(gwRefundedGot.body)).not.toContain("EV-425");
  });

  it("expired link is refused 410; bad signature / wrong version / unticketed are one generic 404", async () => {
    provider.scenario = "success";
    const { order, tx } = await paidOrder(store, ctx);
    await claim(order.orderId);
    const res = await issue(order.orderId, tx.paymentTransactionId, "ota057-ex-1");
    expect(res.body.status).toBe("TICKETED");

    const expired = await ctx.bareGet(
      `/api/v1/itinerary/${tokenFor(order.orderId, res.body.attemptId, -MIN)}`);
    expect(expired.status).toBe(410);
    expect(expired.body.code).toBe("ITINERARY_LINK_EXPIRED");

    const valid = tokenFor(order.orderId, res.body.attemptId);
    const tampered = valid.slice(0, -1) + (valid.endsWith("A") ? "B" : "A");
    const badSig = await ctx.bareGet(`/api/v1/itinerary/${tampered}`);
    expect(badSig.status).toBe(404);
    expect(badSig.body.code).toBe("NOT_FOUND");

    // Correctly signed but for another (superseded/unknown) version.
    const wrongVersion = await ctx.bareGet(
      `/api/v1/itinerary/${tokenFor(order.orderId, randomUUID())}`);
    expect(wrongVersion.status).toBe(404);
    expect(wrongVersion.body.message).toBe(badSig.body.message);

    // Unknown order, correctly signed: indistinguishable.
    const unknownOrder = await ctx.bareGet(
      `/api/v1/itinerary/${tokenFor(randomUUID(), randomUUID())}`);
    expect(unknownOrder.status).toBe(404);
    expect(unknownOrder.body.message).toBe(badSig.body.message);

    // Paid but not ticketed: a signed link still gets nothing.
    const held = await paidOrder(store, ctx);
    const unticketed = await ctx.bareGet(
      `/api/v1/itinerary/${tokenFor(held.order.orderId, randomUUID())}`);
    expect(unticketed.status).toBe(404);
    expect(unticketed.body.message).toBe(badSig.body.message);

    // Garbage shapes never 500.
    for (const junk of ["x", "v1..", "v2.a.b.c.d", `${valid}.extra`]) {
      const got = await ctx.bareGet(`/api/v1/itinerary/${junk}`);
      expect(got.status).toBe(404);
    }
  });

  it("secret/TTL config fails closed in production, dev placeholder only outside it", () => {
    expect(() => itineraryLinkSecret({ NODE_ENV: "production" }))
      .toThrow(/ITINERARY_LINK_SECRET/);
    expect(() => assertItineraryLinkConfigured({ NODE_ENV: "production" }))
      .toThrow(/ITINERARY_LINK_SECRET/);
    expect(itineraryLinkSecret(
      { NODE_ENV: "production", SESSION_SECRET: "real-session-secret" }))
      .toBe("real-session-secret");
    expect(itineraryLinkSecret(
      { NODE_ENV: "production", ITINERARY_LINK_SECRET: "dedicated",
        SESSION_SECRET: "real-session-secret" }))
      .toBe("dedicated");
    expect(itineraryLinkSecret({})).toContain("dev-only");
    expect(itineraryLinkTtlMs({})).toBe(72 * 3600_000);
    expect(itineraryLinkTtlMs({ ITINERARY_LINK_TTL_HOURS: "24" }))
      .toBe(24 * 3600_000);
    for (const bad of ["0", "-1", "721", "1.5", "abc"]) {
      expect(() => itineraryLinkTtlMs({ ITINERARY_LINK_TTL_HOURS: bad }))
        .toThrow(/ITINERARY_LINK_TTL_HOURS/);
    }
    expect(() => assertItineraryLinkConfigured(
      { ITINERARY_LINK_BASE_URL: "not a url" }))
      .toThrow(/ITINERARY_LINK_BASE_URL/);
    expect(() => assertItineraryLinkConfigured(
      { ITINERARY_LINK_BASE_URL: "ftp://example.com" }))
      .toThrow(/ITINERARY_LINK_BASE_URL/);
  });

  it("token verify is shape- and signature-strict; route labels never carry the token", () => {
    const orderId = randomUUID();
    const attemptId = randomUUID();
    const expiresAt = new Date(Date.now() + 3600_000).toISOString();
    const token = mintItineraryToken({ orderId, attemptId, expiresAt });
    expect(verifyItineraryToken(token)).toMatchObject({ orderId, attemptId });
    // Same claims, different secret: rejected.
    expect(verifyItineraryToken(token,
      { ITINERARY_LINK_SECRET: "another-secret" })).toBeNull();
    // Swapped order/version: rejected (signature binds both).
    const swapped = mintItineraryToken(
      { orderId: attemptId, attemptId: orderId, expiresAt });
    expect(verifyItineraryToken(swapped)).toMatchObject(
      { orderId: attemptId, attemptId: orderId });
    expect(verifyItineraryToken(token.replace(orderId, attemptId))).toBeNull();
    expect(verifyItineraryToken("")).toBeNull();
    expect(normalizeRoute("GET", `/api/v1/itinerary/${token}`))
      .toBe("GET /api/v1/itinerary/:token");
  });
});
