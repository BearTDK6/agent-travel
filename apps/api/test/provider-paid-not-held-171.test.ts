/**
 * #171: provider paymentStatus PAID-like without a confirmed hold
 * (not HELD + PNR, not TICKETED) must surface in the support
 * discrepancy queue — the agency/airline took the QR money, staff
 * must re-check / handle manually and never collect again. No
 * amount is asserted until HELD + PNR. Fake values only.
 */
import { describe, expect, it } from "vitest";
import {
  deriveSupportOperations,
  type SupportOperationsFacts,
} from "../src/store.js";

const NOW = "2026-12-16T04:37:00.000Z";
const NO_FACTS: SupportOperationsFacts = { transactions: [], ticketing: null };

function order(overrides: Record<string, unknown> = {}) {
  return {
    status: "AWAITING_PAYMENT" as const,
    pnr: null,
    holdUntil: null,
    // Deadline still in the future: AWAITING_PAYMENT_EXPIRED must
    // not be what surfaces this order.
    payBy: "2026-12-16T06:00:00.000Z",
    totalPriceVnd: 1_900_000,
    bookedTotalPriceVnd: null,
    providerPaymentStatus: "PAID",
    scheduleChangedAt: null,
    priceMismatchAt: null,
    legs: [],
    passengers: [],
    ...overrides,
  } as Parameters<typeof deriveSupportOperations>[0];
}

describe("#171 provider-paid-not-held support operations", () => {
  it("awaiting payment already paid at provider enters discrepancy, asserts no amount", () => {
    const ops = deriveSupportOperations(order(), NO_FACTS, NOW);
    expect(ops.discrepancyReasons).toEqual(["PROVIDER_PAID_NOT_HELD"]);
    expect(ops.queues).toEqual(["discrepancy"]);
    expect(ops.paidAmountVnd).toBe(0);
    expect(ops.providerPaidAmountVnd).toBe(0);
    expect(ops.refundTransactionId).toBeNull();
  });

  it("every non-held status with PAID-like status is flagged", () => {
    for (const status of [
      "UNKNOWN", "REJECTED", "PARTIAL", "EXPIRED", "DRAFT",
    ]) {
      const ops = deriveSupportOperations(
        order({ status, payBy: null }), NO_FACTS, NOW,
      );
      expect(ops.discrepancyReasons).toContain("PROVIDER_PAID_NOT_HELD");
      expect(ops.queues).toContain("discrepancy");
    }
    // HELD without a PNR is not a confirmed hold either.
    const heldNoPnr = deriveSupportOperations(
      order({ status: "HELD", pnr: null, payBy: null }), NO_FACTS, NOW,
    );
    expect(heldNoPnr.discrepancyReasons).toEqual(["PROVIDER_PAID_NOT_HELD"]);
  });

  it("PAID-like spellings are trimmed/case-insensitive, others are not paid", () => {
    for (const providerPaymentStatus of [" paid ", "Success", "COMPLETED", " done "]) {
      const ops = deriveSupportOperations(
        order({ providerPaymentStatus }), NO_FACTS, NOW,
      );
      expect(ops.discrepancyReasons).toEqual(["PROVIDER_PAID_NOT_HELD"]);
    }
    for (const providerPaymentStatus of [
      "PENDING_PAYMENT", "UNPAID", "PAID_PARTIAL", "", null,
    ]) {
      const ops = deriveSupportOperations(
        order({ providerPaymentStatus }), NO_FACTS, NOW,
      );
      expect(ops.discrepancyReasons).toEqual([]);
      expect(ops.queues).toEqual([]);
    }
  });

  it("HELD + PNR paid is the normal provider-paid case, no such reason", () => {
    const ops = deriveSupportOperations(
      order({
        status: "HELD", pnr: "FAKEPNR", payBy: null,
        bookedTotalPriceVnd: 1_900_000,
      }),
      NO_FACTS, NOW,
    );
    expect(ops.discrepancyReasons).not.toContain("PROVIDER_PAID_NOT_HELD");
    expect(ops.providerPaidAmountVnd).toBe(1_900_000);
  });

  it("HELD + whitespace-only PNR paid is not a confirmed hold", () => {
    const ops = deriveSupportOperations(
      order({
        status: "HELD", pnr: "   ", payBy: null,
        bookedTotalPriceVnd: 1_900_000,
      }),
      NO_FACTS, NOW,
    );
    expect(ops.discrepancyReasons).toEqual(["PROVIDER_PAID_NOT_HELD"]);
    expect(ops.queues).toEqual(["discrepancy"]);
    expect(ops.providerPaidAmountVnd).toBe(0);
    expect(ops.paidAmountVnd).toBe(0);
  });

  it("TICKETED paid is the normal end state, no such reason", () => {
    const ops = deriveSupportOperations(
      order({ status: "TICKETED", pnr: "FAKEPNR", payBy: null }),
      NO_FACTS, NOW,
    );
    expect(ops.discrepancyReasons).not.toContain("PROVIDER_PAID_NOT_HELD");
  });

  // #339: the provider collected the QR money and ticketed — support
  // must still read "đã thu" with the agency-held amount, never
  // payment.state "none" / đã thu 0đ. Ticketed stays out of the
  // paid-not-ticketed queue and never offers a gateway refund.
  it("TICKETED + PNR paid reads paid with the agency-held amount", () => {
    const ops = deriveSupportOperations(
      order({
        status: "TICKETED", pnr: "FAKEPNR", payBy: null,
        bookedTotalPriceVnd: 1_850_000,
      }),
      NO_FACTS, NOW,
    );
    expect(ops.paymentState).toBe("paid");
    expect(ops.providerPaidAmountVnd).toBe(1_850_000);
    expect(ops.paidAmountVnd).toBe(1_850_000);
    expect(ops.queues).toEqual([]);
    expect(ops.discrepancyReasons).toEqual([]);
    expect(ops.refundTransactionId).toBeNull();
  });

  it("TICKETED provider-paid with gateway money never double-counts", () => {
    const ops = deriveSupportOperations(
      order({
        status: "TICKETED", pnr: "FAKEPNR", payBy: null,
        bookedTotalPriceVnd: 1_850_000,
      }),
      {
        transactions: [{
          paymentTransactionId: "tx-fake-1", status: "PAID",
          amountVnd: 1_900_000, currency: "VND", refundedTotalVnd: 0,
          expiresAt: NOW, resultAt: NOW, createdAt: NOW,
        }],
        ticketing: null,
      } as SupportOperationsFacts,
      NOW,
    );
    expect(ops.paymentState).toBe("paid");
    expect(ops.providerPaidAmountVnd).toBe(0);
    expect(ops.paidAmountVnd).toBe(1_900_000);
    expect(ops.queues).toEqual([]);
  });

  it("combines with AWAITING_PAYMENT_EXPIRED when the deadline also passed", () => {
    const ops = deriveSupportOperations(
      order({ payBy: "2026-12-16T04:00:00.000Z" }), NO_FACTS, NOW,
    );
    expect(ops.discrepancyReasons).toEqual([
      "AWAITING_PAYMENT_EXPIRED", "PROVIDER_PAID_NOT_HELD",
    ]);
    expect(ops.queues).toEqual(["discrepancy"]);
  });
});
