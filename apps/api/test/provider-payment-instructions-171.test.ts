/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * #171: provider QR payment instructions on the order view. The API
 * exposes them ONLY while the order is AWAITING_PAYMENT — once the
 * provider has been paid (HELD) or the order expired, the QR must
 * never be shown again. Same gate on the read-only OTP lookup view.
 * The stored JSONB is re-validated on read (https QR + positive
 * amount) so a malformed row can never surface a QR. Fake values.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import { MIGRATION_SQL } from "../src/schema.js";
import {
  InMemoryStore, parseProviderPaymentInstructions,
} from "../src/store.js";

const INSTRUCTIONS = {
  qrCodeUrl: "https://example.invalid/qr.png",
  bankCode: "FAKEBANK",
  bankAccountNo: "000111222333",
  bankAccountName: "FAKE ACCOUNT NAME",
  paymentCode: "FAKEPAYCODE1",
  paymentAmountVnd: 1_940_362,
};

const servers: Server[] = [];
afterAll(() => servers.forEach((s) => s.close()));

const sent: { challengeId: string; otp: string }[] = [];

async function start(store: InMemoryStore) {
  const server = createApp(store, undefined, {
    otpSender: { async send(input) { sent.push(input); } },
  }).listen(0);
  servers.push(server);
  const address = server.address();
  if (typeof address !== "object" || address === null) {
    throw new Error("no address");
  }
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

describe("#171 provider payment instructions exposure", () => {
  let store: InMemoryStore;
  let ctx: Awaited<ReturnType<typeof start>>;

  beforeAll(async () => {
    store = new InMemoryStore();
    ctx = await start(store);
  });

  /** Order through the real HTTP flow; worker outcome simulated on
   *  the in-memory record, like the confirmation tests. */
  async function awaitingOrder() {
    const client = await ctx.newClient();
    const created = await client.call("POST", "/api/v1/flight-searches", {
      origin: "HAN", destination: "SGN", departureDate: futureDate(),
      passengers: { adults: 1, children: 0, infants: 0 }, scenario: "success",
    });
    const search = await client.call(
      "GET", `/api/v1/flight-searches/${created.body.searchId}`);
    const offer = search.body.offers[0];
    const quote = await client.call("POST", "/api/v1/flight-quotes", {
      searchId: created.body.searchId, offerId: offer.offerId,
      packageId: offer.farePackages[0].packageId,
    });
    const order = await client.call("POST", "/api/v1/orders", {
      quoteId: quote.body.quoteId,
      passengers: [{
        type: "ADT", firstName: "Van A", lastName: "Nguyen",
        dateOfBirth: "1990-01-01",
      }],
      contact: {
        name: "Nguyen Van A", email: "a@example.com", phone: "0901234567",
      },
      acceptedTerms: true,
    }, { "Idempotency-Key": `ota171-qr-${Math.random()}` });
    expect(order.status).toBe(201);
    expect(order.body.providerPaymentInstructions).toBeNull();
    const record = await store.getOrder(order.body.orderId, client.sessionId);
    record!.status = "AWAITING_PAYMENT";
    record!.providerBookingCode = "DRAFT-FAKE1";
    record!.providerPaymentStatus = "PENDING_PAYMENT";
    record!.providerPaymentInstructions = { ...INSTRUCTIONS };
    const getOrder = async () => {
      const res = await client.call("GET", `/api/v1/orders/${order.body.orderId}`);
      expect(res.status).toBe(200);
      return res.body;
    };
    return { client, order: order.body, record: record!, getOrder };
  }

  it("exposes instructions while AWAITING_PAYMENT, lookup view too", async () => {
    const { order, getOrder } = await awaitingOrder();
    const view = await getOrder();
    expect(view.status).toBe("AWAITING_PAYMENT");
    expect(view.providerPaymentInstructions).toEqual(INSTRUCTIONS);

    // Read-only OTP lookup (other device): same awaiting gate.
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
    expect(lookup.body.providerPaymentInstructions).toEqual(INSTRUCTIONS);
    expect(lookup.body.actions).toEqual([]);
  });

  it("QA #315: awaiting provider deadline reaches order+lookup, own payment stays blocked", async () => {
    const { client, order, record, getOrder } = await awaitingOrder();
    // Worker slice fb3926c stores the draft timeHold in pay_by with
    // hold_until NULL; masking it (paymentBlocked includes
    // AWAITING_PAYMENT) left the QR panel with no deadline at all.
    record.payBy = "2027-01-01T00:00:00.000Z";
    record.holdUntil = null;
    const view = await getOrder();
    expect(view.payBy).toBe("2027-01-01T00:00:00.000Z");
    expect(view.paymentBlocked).toBe(true);

    const device = await ctx.newClient();
    const challenge = await device.call("POST", "/api/v1/order-lookup/challenges", {
      code: order.orderCode, contact: "a@example.com",
    });
    const verified = await device.call("POST", "/api/v1/order-lookup/verify", {
      challengeId: challenge.body.challengeId, otp: sent[sent.length - 1].otp,
    });
    const lookup = await device.call("GET", "/api/v1/order-lookup/order", undefined,
      { "x-lookup-grant": verified.body.grant });
    expect(lookup.body.payBy).toBe("2027-01-01T00:00:00.000Z");
    expect(lookup.body.paymentBlocked).toBe(true);
    void client;

    // Price mismatch stops payment: no deadline inviting a scan at
    // either total (support still sees it via its own view rule).
    record.priceMismatchAt = "2026-12-16T00:00:00.000Z";
    expect((await getOrder()).payBy).toBeNull();
  });

  it("#171: leg payBy follows the order deadline gate (no per-leg invite once blocked)", async () => {
    const { record, getOrder } = await awaitingOrder();
    // A stored per-leg deadline (order_pnrs.pay_by) is shown while
    // the order-level deadline is, and masked with it: the worker
    // only clears orders.pay_by on mismatch/ticketing, so an
    // unmasked leg would keep printing "hạn thanh toán" for an
    // order that must not be paid (again).
    record.payBy = "2027-01-01T00:00:00.000Z";
    record.legs[0].payBy = "2027-01-01T00:00:00.000Z";
    expect((await getOrder()).legs[0].payBy)
      .toBe("2027-01-01T00:00:00.000Z");

    record.priceMismatchAt = "2026-12-16T00:00:00.000Z";
    const mismatch = await getOrder();
    expect(mismatch.payBy).toBeNull();
    expect(mismatch.legs[0].payBy).toBeNull();
    record.priceMismatchAt = null;

    record.status = "HELD";
    expect((await getOrder()).legs[0].payBy)
      .toBe("2027-01-01T00:00:00.000Z");

    record.status = "TICKETED";
    const ticketed = await getOrder();
    expect(ticketed.payBy).toBeNull();
    expect(ticketed.legs[0].payBy).toBeNull();
  });

  it("QA #316: no customer deadline once paying is not the next step", async () => {
    const { record, getOrder } = await awaitingOrder();
    // Stored pay_by survives worker expire/reject paths; the
    // customer view must not print it (order or leg) for statuses
    // that must not be paid, nor once the provider recorded the
    // QR payment — held or still awaiting confirmation.
    record.payBy = "2027-01-01T00:00:00.000Z";
    record.legs[0].payBy = "2027-01-01T00:00:00.000Z";
    for (const status of [
      "EXPIRED", "REJECTED", "UNKNOWN", "SUPPORT_REVIEW",
      "DRAFT", "PENDING", "PARTIAL",
    ] as const) {
      record.status = status;
      const view = await getOrder();
      expect(view.payBy, status).toBeNull();
      expect(view.legs[0].payBy, status).toBeNull();
    }

    record.status = "AWAITING_PAYMENT";
    record.providerPaymentStatus = "DONE";
    const awaitingPaid = await getOrder();
    expect(awaitingPaid.payBy).toBeNull();
    expect(awaitingPaid.legs[0].payBy).toBeNull();

    record.status = "HELD";
    record.pnr = "FAKEPN";
    record.providerPaymentStatus = "PAID";
    const heldPaid = await getOrder();
    expect(heldPaid.payBy).toBeNull();
    expect(heldPaid.legs[0].payBy).toBeNull();

    // Unpaid HELD / AWAITING_PAYMENT still show the deadline.
    record.providerPaymentStatus = null;
    expect((await getOrder()).payBy).toBe("2027-01-01T00:00:00.000Z");
    record.status = "AWAITING_PAYMENT";
    expect((await getOrder()).legs[0].payBy)
      .toBe("2027-01-01T00:00:00.000Z");
  });

  it("hides instructions once HELD/paid or EXPIRED — never re-show QR", async () => {
    const { record, getOrder } = await awaitingOrder();
    expect((await getOrder()).providerPaymentInstructions)
      .toEqual(INSTRUCTIONS);
    // Provider took the money: HELD + PNR + PAID.
    record.status = "HELD";
    record.pnr = "FAKEPN";
    record.providerPaymentStatus = "PAID";
    const held = await getOrder();
    expect(held.providerPaymentStatus).toBe("PAID");
    expect(held.providerPaymentInstructions).toBeNull();

    const expired = await awaitingOrder();
    expired.record.status = "EXPIRED";
    expect((await expired.getOrder()).providerPaymentInstructions).toBeNull();
  });

  it("#171: no QR while awaiting but paid/mismatched/changed/past deadline", async () => {
    const { record, getOrder } = await awaitingOrder();
    expect((await getOrder()).providerPaymentInstructions)
      .toEqual(INSTRUCTIONS);

    // Provider recorded the QR payment, hold not confirmed yet:
    // payBy is masked (QA #316) and the QR itself must go too.
    record.providerPaymentStatus = "PAID";
    expect((await getOrder()).providerPaymentInstructions).toBeNull();
    record.providerPaymentStatus = "PENDING_PAYMENT";

    // Stale amount / changed schedule: scanning pays the old fare.
    record.priceMismatchAt = "2026-12-16T00:00:00.000Z";
    expect((await getOrder()).providerPaymentInstructions).toBeNull();
    record.priceMismatchAt = null;
    record.scheduleChangedAt = "2026-12-16T00:00:00.000Z";
    expect((await getOrder()).providerPaymentInstructions).toBeNull();
    record.scheduleChangedAt = null;

    // Known deadline passed but status not swept to EXPIRED yet.
    record.payBy = "2020-01-01T00:00:00.000Z";
    expect((await getOrder()).providerPaymentInstructions).toBeNull();
    record.payBy = "2027-01-01T00:00:00.000Z";
    expect((await getOrder()).providerPaymentInstructions)
      .toEqual(INSTRUCTIONS);
  });

  it("#335: gateway-recorded money hides QR + deadline while awaiting", async () => {
    const { order, record, getOrder } = await awaitingOrder();
    record.payBy = "2027-01-01T00:00:00.000Z";
    record.legs[0].payBy = "2027-01-01T00:00:00.000Z";
    const unpaid = await getOrder();
    expect(unpaid.providerPaymentInstructions).toEqual(INSTRUCTIONS);
    expect(unpaid.payBy).toBe("2027-01-01T00:00:00.000Z");

    // Gateway PAID recorded while HELD, order later back to
    // AWAITING_PAYMENT: the provider QR must not invite a second
    // payment, and no customer deadline may print (order or leg).
    (store as any).paymentTransactions.push({
      paymentTransactionId: "paytx-fake-335", orderId: order.orderId,
      amountVnd: 1_940_362, currency: "VND", status: "PAID",
      gateway: "fake", redirectUrl: "https://example.invalid/pay",
      expiresAt: "2027-01-01T00:00:00.000Z",
      createdAt: "2026-12-16T00:00:00.000Z",
      gatewayTransactionId: "fake-gw-335",
      resultAt: "2026-12-16T00:01:00.000Z",
    });
    const paid = await getOrder();
    expect(paid.confirmation.stage).toBe("payment-received");
    expect(paid.providerPaymentInstructions).toBeNull();
    expect(paid.payBy).toBeNull();
    expect(paid.legs[0].payBy).toBeNull();
    expect(paid.nextStep).toContain("không thanh toán lại");
  });

  it("stored JSONB is re-validated on read; migration adds the column", () => {
    expect(parseProviderPaymentInstructions(INSTRUCTIONS)).toEqual(INSTRUCTIONS);
    for (const bad of [
      null, undefined, "qr", [],
      { ...INSTRUCTIONS, qrCodeUrl: "http://example.invalid/qr.png" },
      { ...INSTRUCTIONS, qrCodeUrl: "javascript:alert(1)" },
      { ...INSTRUCTIONS, paymentAmountVnd: 0 },
      // #171: sub-đồng rounds to 0 — no 0đ QR; past
      // MAX_SAFE_INTEGER cannot be matched exactly.
      { ...INSTRUCTIONS, paymentAmountVnd: 0.4 },
      { ...INSTRUCTIONS, paymentAmountVnd: 1e20 },
      { ...INSTRUCTIONS, paymentAmountVnd: "1940362" },
      { qrCodeUrl: INSTRUCTIONS.qrCodeUrl },
    ]) {
      expect(parseProviderPaymentInstructions(bad)).toBeNull();
    }
    // QA #289: the defensive read mirrors the worker parse — a
    // numeric bank/payment code in a stored row is kept, garbage
    // numbers and overlong codes read as null, never truncated
    // into a wrong-but-plausible account / transfer content.
    expect(parseProviderPaymentInstructions({
      ...INSTRUCTIONS,
      bankCode: 970422, bankAccountNo: 111222333, paymentCode: 424242,
    })).toMatchObject({
      bankCode: "970422", bankAccountNo: "111222333",
      paymentCode: "424242",
    });
    for (const bad of [0, -1, 1.5, Number.NaN,
      Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(parseProviderPaymentInstructions({
        ...INSTRUCTIONS, bankCode: bad, bankAccountNo: bad,
        paymentCode: bad,
      })).toMatchObject({
        bankCode: null, bankAccountNo: null, paymentCode: null,
      });
    }
    expect(parseProviderPaymentInstructions({
      ...INSTRUCTIONS, bankAccountName: 12345,
    })?.bankAccountName).toBeNull();
    expect(parseProviderPaymentInstructions({
      ...INSTRUCTIONS,
      bankCode: "B".repeat(65), bankAccountNo: "1".repeat(65),
      bankAccountName: "N".repeat(129), paymentCode: "P".repeat(129),
    })).toMatchObject({
      bankCode: null, bankAccountNo: null,
      bankAccountName: null, paymentCode: null,
    });
    expect(parseProviderPaymentInstructions({
      ...INSTRUCTIONS,
      bankAccountNo: ` ${"1".repeat(64)} `,
      paymentCode: "P".repeat(128),
    })).toMatchObject({
      bankAccountNo: "1".repeat(64), paymentCode: "P".repeat(128),
    });
    // QA #291: stored placeholder bank/payment fields read as
    // null, mirroring the worker parse — never copy values.
    expect(parseProviderPaymentInstructions({
      ...INSTRUCTIONS,
      bankCode: "N/A", bankAccountNo: "\u2014",
      bankAccountName: "UNKNOWN", paymentCode: "n/a.",
    })).toMatchObject({
      bankCode: null, bankAccountNo: null, bankAccountName: null,
      paymentCode: null,
    });
    expect(MIGRATION_SQL).toContain(
      "ALTER TABLE orders ADD COLUMN IF NOT EXISTS " +
      "provider_payment_instructions JSONB;");
  });
});
