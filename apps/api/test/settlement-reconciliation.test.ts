/**
 * OTA-065 (#66): settlement reconciliation sample set.
 *
 * Gateway settlement lines (fake) vs internal transactions, PNR,
 * ticket documents, refunds and the frozen service fee. Acceptance:
 * every discrepancy in the sample set carries an owning role and a
 * deterministic reference code; evidence is sanitized (masked PNR /
 * documents only, no passenger or contact data anywhere).
 */
import { describe, expect, it } from "vitest";
import {
  reconcileSettlement,
  type GatewaySettlementLine,
  type SettlementOrderFacts,
} from "../src/settlement-reconciliation.js";

const TOTAL = 4_283_000;
const FEE = 100_000;

function order(
  overrides: Partial<SettlementOrderFacts> & { orderId: string },
): SettlementOrderFacts {
  return {
    orderCode: `OTA-${overrides.orderId.toUpperCase()}`,
    status: "HELD",
    totalPriceVnd: TOTAL,
    serviceFeeVnd: FEE,
    pnrMasked: "***123",
    documentsMasked: [],
    transactions: [
      {
        paymentTransactionId: `tx-${overrides.orderId}`,
        gatewayTransactionId: `gw-${overrides.orderId}`,
        amountVnd: TOTAL,
        status: "PAID",
        refundedTotalVnd: 0,
      },
    ],
    refunds: [],
    ...overrides,
  };
}

function payLine(orderId: string, amountVnd = TOTAL): GatewaySettlementLine {
  return {
    gatewayTransactionId: `gw-${orderId}`,
    paymentTransactionId: `tx-${orderId}`,
    kind: "PAYMENT",
    amountVnd,
    currency: "VND",
  };
}

function feeLine(orderId: string, amountVnd = FEE): GatewaySettlementLine {
  return {
    gatewayTransactionId: `gw-fee-${orderId}`,
    paymentTransactionId: `tx-${orderId}`,
    kind: "FEE",
    amountVnd,
    currency: "VND",
  };
}

describe("OTA-065 settlement reconciliation", () => {
  it("clean ticketed order matches payment + fee with no discrepancy", () => {
    const report = reconcileSettlement(
      [order({ orderId: "clean", status: "TICKETED", documentsMasked: ["***1234"] })],
      [payLine("clean"), feeLine("clean")],
    );
    expect(report.discrepancies).toEqual([]);
    expect(report.matchedPayments).toBe(1);
    expect(report.matchedFees).toBe(1);
    expect(report.totals).toEqual({
      gatewayPaymentTotalVnd: TOTAL,
      internalCollectedTotalVnd: TOTAL,
      gatewayRefundTotalVnd: 0,
      internalRefundTotalVnd: 0,
      gatewayFeeTotalVnd: FEE,
      expectedFeeTotalVnd: FEE,
    });
  });

  it("matched refund by evidence ref, and by transaction total without one", () => {
    const refund = {
      refundId: "rf-1",
      paymentTransactionId: "tx-rf",
      amountVnd: 500_000,
      evidenceRef: "EV-RF-1",
    };
    const withRef = reconcileSettlement(
      [order({ orderId: "rf", refunds: [refund] })],
      [
        payLine("rf"),
        feeLine("rf"),
        {
          gatewayTransactionId: "gw-rf-1",
          refundEvidenceRef: "EV-RF-1",
          kind: "REFUND",
          amountVnd: 500_000,
          currency: "VND",
        },
      ],
    );
    expect(withRef.discrepancies).toEqual([]);
    expect(withRef.matchedRefunds).toBe(1);

    const withoutRef = reconcileSettlement(
      [order({ orderId: "rf", refunds: [refund] })],
      [
        payLine("rf"),
        feeLine("rf"),
        {
          gatewayTransactionId: "gw-rf-1",
          paymentTransactionId: "tx-rf",
          kind: "REFUND",
          amountVnd: 500_000,
          currency: "VND",
        },
      ],
    );
    expect(withoutRef.discrepancies).toEqual([]);
    expect(withoutRef.matchedRefunds).toBe(1);
  });

  it("sample set: every discrepancy type has an owner and a reference code", () => {
    const orders: SettlementOrderFacts[] = [
      // Gateway amount + fee both off.
      order({ orderId: "amt" }),
      // Settled by gateway, internal transaction FAILED.
      order({
        orderId: "snp",
        transactions: [{
          paymentTransactionId: "tx-snp", gatewayTransactionId: "gw-snp",
          amountVnd: TOTAL, status: "FAILED", refundedTotalVnd: 0,
        }],
      }),
      // Paid internally, never settled; fee line also missing is not
      // raised (payment itself unsettled).
      order({ orderId: "pns" }),
      // Settled payment, no fee line.
      order({ orderId: "fms" }),
      // Transaction amount differs from the accepted order total.
      order({
        orderId: "tot",
        transactions: [{
          paymentTransactionId: "tx-tot", gatewayTransactionId: "gw-tot",
          amountVnd: TOTAL - 50_000, status: "PAID", refundedTotalVnd: 0,
        }],
      }),
      // Recorded refund never settled.
      order({
        orderId: "rns",
        refunds: [{
          refundId: "rf-rns", paymentTransactionId: "tx-rns",
          amountVnd: 200_000, evidenceRef: "EV-RNS",
        }],
      }),
      // Settled refund amount differs from the recorded refund.
      order({
        orderId: "ram",
        refunds: [{
          refundId: "rf-ram", paymentTransactionId: "tx-ram",
          amountVnd: 200_000, evidenceRef: "EV-RAM",
        }],
      }),
      // Refunds exceed what was collected (both settled lines match).
      order({
        orderId: "rex",
        status: "REFUNDED",
        transactions: [{
          paymentTransactionId: "tx-rex", gatewayTransactionId: "gw-rex",
          amountVnd: TOTAL, status: "REFUNDED", refundedTotalVnd: TOTAL + 1_000,
        }],
        refunds: [
          { refundId: "rf-rex-1", paymentTransactionId: "tx-rex", amountVnd: TOTAL, evidenceRef: "EV-REX-1" },
          { refundId: "rf-rex-2", paymentTransactionId: "tx-rex", amountVnd: 1_000, evidenceRef: "EV-REX-2" },
        ],
      }),
      // Collected money, no provider PNR.
      order({ orderId: "pnr", pnrMasked: null }),
      // Ticketed without documents.
      order({ orderId: "doc", status: "TICKETED" }),
      // Documents exist but the order is not ticketed.
      order({ orderId: "dwo", documentsMasked: ["***9876"] }),
      // Fully refunded after ticketing.
      order({
        orderId: "rat",
        status: "TICKETED",
        documentsMasked: ["***5555"],
        transactions: [{
          paymentTransactionId: "tx-rat", gatewayTransactionId: "gw-rat",
          amountVnd: TOTAL, status: "REFUNDED", refundedTotalVnd: TOTAL,
        }],
        refunds: [{
          refundId: "rf-rat", paymentTransactionId: "tx-rat",
          amountVnd: TOTAL, evidenceRef: "EV-RAT",
        }],
      }),
      // Gateway reference on the line differs from the stored one.
      order({ orderId: "ref" }),
      // Currency mismatch on an otherwise matching payment.
      order({ orderId: "cur" }),
    ];

    const lines: GatewaySettlementLine[] = [
      payLine("amt", TOTAL - 1_000),
      feeLine("amt", FEE - 5_000),
      payLine("snp"),
      feeLine("snp"),
      payLine("fms"),
      payLine("tot", TOTAL - 50_000),
      feeLine("tot"),
      payLine("rns"),
      feeLine("rns"),
      payLine("ram"),
      feeLine("ram"),
      { gatewayTransactionId: "gw-ram-rf", refundEvidenceRef: "EV-RAM", kind: "REFUND", amountVnd: 199_000, currency: "VND" },
      payLine("rex"),
      feeLine("rex"),
      { gatewayTransactionId: "gw-rex-rf1", refundEvidenceRef: "EV-REX-1", kind: "REFUND", amountVnd: TOTAL, currency: "VND" },
      { gatewayTransactionId: "gw-rex-rf2", refundEvidenceRef: "EV-REX-2", kind: "REFUND", amountVnd: 1_000, currency: "VND" },
      payLine("pnr"),
      feeLine("pnr"),
      payLine("doc"),
      feeLine("doc"),
      payLine("dwo"),
      feeLine("dwo"),
      payLine("rat"),
      feeLine("rat"),
      { gatewayTransactionId: "gw-rat-rf", refundEvidenceRef: "EV-RAT", kind: "REFUND", amountVnd: TOTAL, currency: "VND" },
      { gatewayTransactionId: "gw-ref-OTHER", paymentTransactionId: "tx-ref", kind: "PAYMENT", amountVnd: TOTAL, currency: "VND" },
      feeLine("ref"),
      { ...payLine("cur"), currency: "USD" },
      feeLine("cur"),
      // Unknown transaction, unknown refund, duplicates, invalid line.
      { gatewayTransactionId: "gw-unknown", paymentTransactionId: "tx-unknown", kind: "PAYMENT", amountVnd: 123_000, currency: "VND" },
      { gatewayTransactionId: "gw-unknown-rf", refundEvidenceRef: "EV-UNKNOWN", kind: "REFUND", amountVnd: 45_000, currency: "VND" },
      payLine("amt", TOTAL - 1_000), // exact duplicate line
      { gatewayTransactionId: "gw-amt-second", paymentTransactionId: "tx-amt", kind: "PAYMENT", amountVnd: TOTAL, currency: "VND" },
      { gatewayTransactionId: "gw-fee-amt-second", paymentTransactionId: "tx-amt", kind: "FEE", amountVnd: FEE, currency: "VND" },
      { gatewayTransactionId: "", kind: "PAYMENT", amountVnd: -1, currency: "VND" },
    ];

    const report = reconcileSettlement(orders, lines);
    const types = new Set(report.discrepancies.map((d) => d.type));
    expect(types).toEqual(new Set([
      "INVALID_GATEWAY_LINE",
      "DUPLICATE_GATEWAY_LINE",
      "GATEWAY_LINE_UNKNOWN_TRANSACTION",
      "GATEWAY_REFERENCE_MISMATCH",
      "GATEWAY_CURRENCY_MISMATCH",
      "GATEWAY_AMOUNT_MISMATCH",
      "SETTLED_NOT_PAID",
      "PAID_NOT_SETTLED",
      "ORDER_TOTAL_MISMATCH",
      "REFUND_SETTLED_NOT_RECORDED",
      "REFUND_AMOUNT_MISMATCH",
      "REFUND_NOT_SETTLED",
      "REFUND_EXCEEDS_PAID",
      "FEE_AMOUNT_MISMATCH",
      "FEE_LINE_MISSING",
      "PAID_WITHOUT_PNR",
      "TICKETED_WITHOUT_DOCUMENTS",
      "DOCUMENTS_WITHOUT_TICKETED_ORDER",
      "REFUNDED_AFTER_TICKETING",
    ]));

    // Acceptance: every discrepancy has an owner, an action and a
    // unique deterministic reference code.
    const codes = report.discrepancies.map((d) => d.referenceCode);
    expect(new Set(codes).size).toBe(codes.length);
    for (const d of report.discrepancies) {
      expect(d.referenceCode).toMatch(/^REC-[A-Z]{3}-[0-9A-F]{10}$/);
      expect(["support", "support_lead"]).toContain(d.ownerRole);
      expect(d.action).not.toBe("");
      expect(d.detail).not.toBe("");
    }
    // Money/gateway discrepancies go to the lead; PNR/document
    // handling stays with support.
    const byType = new Map(report.discrepancies.map((d) => [d.type, d]));
    expect(byType.get("GATEWAY_AMOUNT_MISMATCH")?.ownerRole).toBe("support_lead");
    expect(byType.get("PAID_WITHOUT_PNR")?.ownerRole).toBe("support");
    expect(byType.get("TICKETED_WITHOUT_DOCUMENTS")?.ownerRole).toBe("support");
    expect(byType.get("GATEWAY_AMOUNT_MISMATCH")?.expectedAmountVnd).toBe(TOTAL);
    expect(byType.get("GATEWAY_AMOUNT_MISMATCH")?.actualAmountVnd).toBe(TOTAL - 1_000);

    // Deterministic: same inputs, byte-identical report.
    expect(reconcileSettlement(orders, lines)).toEqual(report);

    // Sanitized evidence: no masked PNR/document values leak either.
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain("***123");
    expect(serialized).not.toContain("***9876");
    expect(serialized).not.toContain("***5555");
  });

  it("zero-fee settled order needs no fee line", () => {
    const report = reconcileSettlement(
      [order({ orderId: "free", serviceFeeVnd: 0 })],
      [payLine("free")],
    );
    expect(report.discrepancies).toEqual([]);
  });
});
