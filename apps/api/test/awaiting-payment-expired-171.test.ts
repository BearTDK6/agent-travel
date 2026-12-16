/**
 * #171: an AWAITING_PAYMENT order past the provider payment deadline
 * must surface in the support discrepancy queue — the customer is
 * told to contact support and not pay again, and a QR paid just
 * before the deadline may not be recorded yet. Before this slice the
 * order sat in no queue at all. Fake values only.
 */
import { describe, expect, it } from "vitest";
import {
  deriveSupportOperations,
  type SupportOperationsFacts,
} from "../src/store.js";

const NOW = "2026-12-16T02:15:00.000Z";
const NO_FACTS: SupportOperationsFacts = { transactions: [], ticketing: null };

function order(overrides: Record<string, unknown> = {}) {
  return {
    status: "AWAITING_PAYMENT" as const,
    pnr: null,
    holdUntil: null,
    payBy: "2026-12-16T02:00:00.000Z",
    totalPriceVnd: 1_900_000,
    bookedTotalPriceVnd: null,
    providerPaymentStatus: "PENDING_PAYMENT",
    scheduleChangedAt: null,
    priceMismatchAt: null,
    legs: [],
    passengers: [],
    ...overrides,
  } as Parameters<typeof deriveSupportOperations>[0];
}

describe("#171 awaiting-payment expired support operations", () => {
  it("past payBy enters the discrepancy queue, collects nothing", () => {
    const ops = deriveSupportOperations(order(), NO_FACTS, NOW);
    expect(ops.discrepancyReasons).toEqual(["AWAITING_PAYMENT_EXPIRED"]);
    expect(ops.queues).toEqual(["discrepancy"]);
    expect(ops.paidAmountVnd).toBe(0);
    expect(ops.providerPaidAmountVnd).toBe(0);
    expect(ops.paymentState).toBe("none");
    expect(ops.refundTransactionId).toBeNull();
  });

  it("falls back to holdUntil when payBy is missing", () => {
    const ops = deriveSupportOperations(
      order({ payBy: null, holdUntil: "2026-12-16T01:00:00.000Z" }),
      NO_FACTS, NOW,
    );
    expect(ops.discrepancyReasons).toEqual(["AWAITING_PAYMENT_EXPIRED"]);
    expect(ops.queues).toEqual(["discrepancy"]);
  });

  it("payBy wins over a past holdUntil while it is still pending", () => {
    const ops = deriveSupportOperations(
      order({
        payBy: "2026-12-16T03:00:00.000Z",
        holdUntil: "2026-12-16T01:00:00.000Z",
      }),
      NO_FACTS, NOW,
    );
    expect(ops.discrepancyReasons).toEqual([]);
    expect(ops.queues).toEqual([]);
  });

  it("deadline exactly at now counts as passed", () => {
    const ops = deriveSupportOperations(order({ payBy: NOW }), NO_FACTS, NOW);
    expect(ops.discrepancyReasons).toEqual(["AWAITING_PAYMENT_EXPIRED"]);
  });

  it("missing or unparseable deadline never invents an expiry", () => {
    for (const overrides of [
      { payBy: null, holdUntil: null },
      { payBy: "not-a-date", holdUntil: "2026-12-16T01:00:00.000Z" },
      { payBy: "2026-12-16T03:00:00.000Z" },
    ]) {
      const ops = deriveSupportOperations(order(overrides), NO_FACTS, NOW);
      expect(ops.discrepancyReasons).toEqual([]);
      expect(ops.queues).toEqual([]);
    }
  });

  it("#337 gateway money recorded past the QR deadline is PAID_NOT_TICKETABLE, not QR-expired", () => {
    const tx = (status: string, refundedTotalVnd = 0) => ({
      transactions: [{
        paymentTransactionId: "fake-tx-337",
        status, amountVnd: 1_900_000, currency: "VND",
        refundedTotalVnd, resultAt: NOW, expiresAt: NOW, createdAt: NOW,
      }],
      ticketing: null,
    }) as SupportOperationsFacts;
    const paid = deriveSupportOperations(order(), tx("PAID"), NOW);
    expect(paid.discrepancyReasons).toEqual(["PAID_NOT_TICKETABLE"]);
    expect(paid.queues).toEqual(["paid-not-ticketed", "discrepancy"]);
    expect(paid.paymentState).toBe("paid");
    // Fully refunded gateway money is resolved: no QR-expired
    // reason resurrects the case.
    const refunded = deriveSupportOperations(
      order(), tx("REFUNDED", 1_900_000), NOW);
    expect(refunded.discrepancyReasons).toEqual([]);
    expect(refunded.queues).toEqual([]);
    // Provider-QR money keeps the combined reasons (pinned in
    // provider-paid-not-held-171.test.ts).
    const provider = deriveSupportOperations(
      order({ providerPaymentStatus: "PAID" }), NO_FACTS, NOW);
    expect(provider.discrepancyReasons).toEqual([
      "AWAITING_PAYMENT_EXPIRED", "PROVIDER_PAID_NOT_HELD",
    ]);
  });

  it("other statuses past their deadline get no such reason", () => {
    for (const status of ["HELD", "EXPIRED", "TICKETED", "DRAFT"]) {
      const ops = deriveSupportOperations(order({ status }), NO_FACTS, NOW);
      expect(ops.discrepancyReasons).not.toContain(
        "AWAITING_PAYMENT_EXPIRED",
      );
    }
  });
});
