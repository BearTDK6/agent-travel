/**
 * #171: an Airdata QR order the provider already collected on
 * (HELD + PNR + provider paymentStatus PAID, no gateway transaction
 * of ours) must be visible to support as paid-not-ticketed with the
 * amount the agency holds — that queue is where staff watch ticketing
 * and run the manual agency cancel/refund. Fake values only.
 */
import { describe, expect, it } from "vitest";
import {
  agencyRefundedTotalFromNotes,
  deriveSupportOperations,
  type SupportOperationsFacts,
} from "../src/store.js";

const NOW = "2026-12-16T00:30:00.000Z";
const NO_FACTS: SupportOperationsFacts = { transactions: [], ticketing: null };

function order(overrides: Record<string, unknown> = {}) {
  return {
    status: "HELD" as const,
    pnr: "FAKEPNR1",
    holdUntil: "2026-12-20T00:00:00.000Z",
    payBy: null,
    totalPriceVnd: 1_900_000,
    bookedTotalPriceVnd: 1_940_362,
    providerPaymentStatus: "PAID",
    scheduleChangedAt: null,
    priceMismatchAt: null,
    legs: [],
    passengers: [],
    ...overrides,
  } as Parameters<typeof deriveSupportOperations>[0];
}

describe("#171 provider-paid support operations", () => {
  it("provider PAID with no gateway transaction is paid-not-ticketed", () => {
    const ops = deriveSupportOperations(order(), NO_FACTS, NOW);
    expect(ops.paymentState).toBe("paid");
    expect(ops.paidAmountVnd).toBe(1_940_362);
    // The whole amount is agency-held: support must show the manual
    // agency refund flow, not a gateway record-refund.
    expect(ops.providerPaidAmountVnd).toBe(1_940_362);
    expect(ops.refundableVnd).toBe(1_940_362);
    expect(ops.refundedTotalVnd).toBe(0);
    expect(ops.queues).toEqual(["paid-not-ticketed"]);
    // Provider tickets, not us: no PAID_NOT_TICKETABLE discrepancy,
    // and no fake record-refund candidate without a transaction.
    expect(ops.discrepancyReasons).toEqual([]);
    expect(ops.refundTransactionId).toBeNull();
    expect(ops.ticketingTransactionId).toBeNull();
  });

  it("falls back to the order total without a booked total", () => {
    const ops = deriveSupportOperations(
      order({ bookedTotalPriceVnd: null, providerPaymentStatus: " success " }),
      NO_FACTS, NOW,
    );
    expect(ops.paidAmountVnd).toBe(1_900_000);
    expect(ops.providerPaidAmountVnd).toBe(1_900_000);
    expect(ops.queues).toEqual(["paid-not-ticketed"]);
  });

  it("PENDING_PAYMENT or a missing PNR collects nothing", () => {
    for (const overrides of [
      { providerPaymentStatus: "PENDING_PAYMENT" },
      { providerPaymentStatus: null },
    ]) {
      const ops = deriveSupportOperations(order(overrides), NO_FACTS, NOW);
      expect(ops.paidAmountVnd).toBe(0);
      expect(ops.providerPaidAmountVnd).toBe(0);
      expect(ops.queues).toEqual([]);
      expect(ops.paymentState).toBe("none");
    }
    // Paid at the provider but no confirmed hold: still collects
    // nothing here (no amount asserted), but staff must see it —
    // PROVIDER_PAID_NOT_HELD discrepancy (see
    // provider-paid-not-held-171.test.ts).
    for (const overrides of [
      { pnr: null },
      { status: "AWAITING_PAYMENT" },
    ]) {
      const ops = deriveSupportOperations(order(overrides), NO_FACTS, NOW);
      expect(ops.paidAmountVnd).toBe(0);
      expect(ops.providerPaidAmountVnd).toBe(0);
      expect(ops.discrepancyReasons).toEqual(["PROVIDER_PAID_NOT_HELD"]);
      expect(ops.queues).toEqual(["discrepancy"]);
      // #171: never "none" — staff must not read "chưa thu tiền"
      // for money the provider already recorded.
      expect(ops.paymentState).toBe("provider-paid-not-held");
    }
  });

  it("gateway money already collected is never double-counted", () => {
    const facts: SupportOperationsFacts = {
      transactions: [{
        paymentTransactionId: "fake-tx-171",
        status: "PAID",
        amountVnd: 1_900_000,
        currency: "VND",
        refundedTotalVnd: 0,
        resultAt: NOW,
        expiresAt: NOW,
        createdAt: NOW,
      }],
      ticketing: null,
    };
    const ops = deriveSupportOperations(order(), facts, NOW);
    expect(ops.paidAmountVnd).toBe(1_900_000);
    expect(ops.providerPaidAmountVnd).toBe(0);
    expect(ops.refundTransactionId).toBe("fake-tx-171");
  });

  it("stale gateway session never masks provider-paid-not-held", () => {
    const tx = (status: string) => ({
      transactions: [{
        paymentTransactionId: "fake-tx-171b",
        status, amountVnd: 1_900_000, currency: "VND",
        refundedTotalVnd: 0, resultAt: null,
        expiresAt: "2026-12-20T00:00:00.000Z", createdAt: NOW,
      }],
      ticketing: null,
    }) as SupportOperationsFacts;
    // OPEN/EXPIRED/FAILED gateway session + provider PAID, no PNR:
    // the recorded provider payment owns the state.
    for (const status of ["OPEN", "EXPIRED", "FAILED"]) {
      const ops = deriveSupportOperations(
        order({ pnr: null }), tx(status), NOW);
      expect(ops.paymentState).toBe("provider-paid-not-held");
      expect(ops.paidAmountVnd).toBe(0);
    }
    // Gateway money actually collected keeps "paid" (truthful, and
    // the PROVIDER_PAID_NOT_HELD reason still flags the other rail).
    const both = deriveSupportOperations(
      order({ pnr: null }), tx("PAID"), NOW);
    expect(both.paymentState).toBe("paid");
    expect(both.discrepancyReasons).toContain("PROVIDER_PAID_NOT_HELD");
    // #339: TICKETED is the normal end state, not paid-not-held —
    // but the provider-collected amount stays on the books: support
    // reads "paid" with the agency-held sum (manual agency-refund
    // recording), never "none" / đã thu 0đ, and ticketed stays out
    // of every queue with no gateway refund candidate.
    const ticketed = deriveSupportOperations(
      order({ status: "TICKETED" }), NO_FACTS, NOW);
    expect(ticketed.paymentState).toBe("paid");
    expect(ticketed.providerPaidAmountVnd).toBe(1_940_362);
    expect(ticketed.paidAmountVnd).toBe(1_940_362);
    expect(ticketed.queues).toEqual([]);
    expect(ticketed.discrepancyReasons).toEqual([]);
    expect(ticketed.refundTransactionId).toBeNull();
  });

  it("#343 ticketed provider-paid without a PNR still reads paid", () => {
    // Ticketing is the confirmed end state: a missing/blank PNR must
    // not drop the agency-held sum back to "none" / đã thu 0đ with
    // no queue (provider-paid-not-held excludes TICKETED), which hid
    // the manual agency-refund recording.
    for (const pnr of [null, "  "]) {
      const ops = deriveSupportOperations(
        order({ status: "TICKETED", pnr }), NO_FACTS, NOW);
      expect(ops.paymentState).toBe("paid");
      expect(ops.providerPaidAmountVnd).toBe(1_940_362);
      expect(ops.paidAmountVnd).toBe(1_940_362);
      expect(ops.refundableVnd).toBe(1_940_362);
      expect(ops.queues).toEqual([]);
      expect(ops.discrepancyReasons).toEqual([]);
      expect(ops.refundTransactionId).toBeNull();
    }
    // HELD without a PNR is unchanged: no amount asserted, staff
    // see PROVIDER_PAID_NOT_HELD instead.
    const held = deriveSupportOperations(
      order({ pnr: "  " }), NO_FACTS, NOW);
    expect(held.paymentState).toBe("provider-paid-not-held");
    expect(held.providerPaidAmountVnd).toBe(0);
    expect(held.discrepancyReasons).toEqual(["PROVIDER_PAID_NOT_HELD"]);
  });

  it("#355 recorded agency refund drives support state and queues", () => {
    const facts = (agencyRefundedTotalVnd: number): SupportOperationsFacts =>
      ({ transactions: [], ticketing: null, agencyRefundedTotalVnd });
    // Full manual agency refund on HELD + PNR: resolved, not "paid"
    // with the full amount still refundable in paid-not-ticketed.
    const full = deriveSupportOperations(order(), facts(1_940_362), NOW);
    expect(full.paymentState).toBe("refunded");
    expect(full.refundedTotalVnd).toBe(1_940_362);
    expect(full.refundableVnd).toBe(0);
    expect(full.queues).toEqual([]);
    expect(full.discrepancyReasons).toEqual([]);
    // Partial: remainder stays manual agency work.
    const partial = deriveSupportOperations(order(), facts(900_000), NOW);
    expect(partial.paymentState).toBe("partially-refunded");
    expect(partial.refundableVnd).toBe(1_040_362);
    expect(partial.queues).toEqual(["paid-not-ticketed", "discrepancy"]);
    expect(partial.discrepancyReasons).toEqual(["PARTIAL_REFUND"]);
    // Ticketed + fully agency-refunded surfaces for void/recovery.
    const ticketed = deriveSupportOperations(
      order({ status: "TICKETED" }), facts(1_940_362), NOW);
    expect(ticketed.paymentState).toBe("refunded");
    expect(ticketed.discrepancyReasons)
      .toEqual(["REFUNDED_AFTER_TICKETING"]);
    // Gateway money collected: agency notes never double-count.
    const gateway = deriveSupportOperations(order(), {
      transactions: [{
        paymentTransactionId: "tx-1", status: "PAID",
        amountVnd: 1_940_362, currency: "VND", refundedTotalVnd: 0,
        resultAt: NOW, expiresAt: NOW, createdAt: NOW,
      }],
      ticketing: null, agencyRefundedTotalVnd: 1_940_362,
    }, NOW);
    expect(gateway.providerPaidAmountVnd).toBe(0);
    expect(gateway.refundedTotalVnd).toBe(0);
    expect(gateway.paymentState).toBe("paid");
  });

  it("#355 only REFUNDED agency notes count toward the total", () => {
    expect(agencyRefundedTotalFromNotes([
      "[agency-refund] outcome=REFUNDED amountVnd=900000 evidenceRef=AG-1",
      "[agency-refund] outcome=APPROVED amountVnd=1040362 evidenceRef=AG-2",
      "[agency-refund] outcome=REFUNDED amountVnd=1040362 evidenceRef=AG-3",
      "ghi chú thường",
      "[agency-refund] outcome=REFUNDED amountVnd=0 evidenceRef=AG-4",
      // #356: hand-typed huge amount ignored on both sides (the SQL
      // mirror's ::bigint cast must never see it).
      "[agency-refund] outcome=REFUNDED amountVnd=99999999999999999999 evidenceRef=AG-5",
    ])).toBe(1_940_362);
  });
});
