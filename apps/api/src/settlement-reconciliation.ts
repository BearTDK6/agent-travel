/**
 * OTA-065 (#66): settlement reconciliation — gateway settlement lines
 * vs internal transactions, PNR, ticket documents, refunds and fees.
 *
 * Pure engine, no I/O: the caller supplies the gateway's settlement
 * lines (fake/sample data until a real gateway exists, OTA-051) and
 * the internal order facts, and gets back every discrepancy with a
 * deterministic reference code and an owning role, plus matched
 * totals. Nothing here moves money, calls a gateway or issues
 * tickets.
 *
 * Privacy: inputs carry masked PNR / masked document numbers only;
 * outputs carry internal ids (staff handles), amounts and codes —
 * never passenger/contact data, a full PNR or a full document
 * number. The expected fee is the order's frozen service-fee
 * snapshot (OTA-028); the fee schedule itself is still PO-pending
 * (OTA-026, #27), so a fee discrepancy means "gateway fee differs
 * from what the customer accepted", not "fee schedule is wrong".
 */
import { createHash } from "node:crypto";
import type { SupportRole } from "./support.js";

export type SettlementLineKind = "PAYMENT" | "REFUND" | "FEE";

/** One line of a gateway settlement file/report. */
export interface GatewaySettlementLine {
  gatewayTransactionId: string;
  /** Internal transaction the gateway says this line belongs to. */
  paymentTransactionId?: string | null;
  /** For REFUND lines: the evidence ref of the recorded refund. */
  refundEvidenceRef?: string | null;
  kind: SettlementLineKind;
  amountVnd: number;
  currency: string;
}

export interface SettlementTransactionFacts {
  paymentTransactionId: string;
  gatewayTransactionId: string | null;
  amountVnd: number;
  /** PaymentTransactionStatus value (OPEN/PAID/LATE_PAID/...). */
  status: string;
  refundedTotalVnd: number;
}

export interface SettlementRefundFacts {
  refundId: string;
  paymentTransactionId: string;
  amountVnd: number;
  evidenceRef: string;
}

/** Internal facts for one order, as read by the caller. */
export interface SettlementOrderFacts {
  orderId: string;
  orderCode: string;
  /** OrderStatus value (HELD/TICKETED/...). */
  status: string;
  totalPriceVnd: number;
  /** Frozen service-fee snapshot the customer accepted (OTA-028). */
  serviceFeeVnd: number;
  /** Masked PNR (e.g. "***123") or null; never the full PNR. */
  pnrMasked: string | null;
  /** Masked ticket documents (***last4); empty until ticketed. */
  documentsMasked: string[];
  transactions: SettlementTransactionFacts[];
  refunds: SettlementRefundFacts[];
}

export type SettlementDiscrepancyType =
  | "INVALID_GATEWAY_LINE"
  | "DUPLICATE_GATEWAY_LINE"
  | "GATEWAY_LINE_UNKNOWN_TRANSACTION"
  | "GATEWAY_REFERENCE_MISMATCH"
  | "GATEWAY_CURRENCY_MISMATCH"
  | "GATEWAY_AMOUNT_MISMATCH"
  | "SETTLED_NOT_PAID"
  | "PAID_NOT_SETTLED"
  | "ORDER_TOTAL_MISMATCH"
  | "REFUND_SETTLED_NOT_RECORDED"
  | "REFUND_AMOUNT_MISMATCH"
  | "REFUND_NOT_SETTLED"
  | "REFUND_EXCEEDS_PAID"
  | "FEE_AMOUNT_MISMATCH"
  | "FEE_LINE_MISSING"
  | "PAID_WITHOUT_PNR"
  | "TICKETED_WITHOUT_DOCUMENTS"
  | "DOCUMENTS_WITHOUT_TICKETED_ORDER"
  | "REFUNDED_AFTER_TICKETING";

export interface SettlementDiscrepancy {
  /** Deterministic: REC-<type short>-<10 hex of the stable key>. */
  referenceCode: string;
  type: SettlementDiscrepancyType;
  severity: "high" | "medium";
  /** Who owns handling this discrepancy. */
  ownerRole: SupportRole;
  /** Next handling step, as a stable action code. */
  action: string;
  orderId: string | null;
  orderCode: string | null;
  paymentTransactionId: string | null;
  gatewayTransactionId: string | null;
  expectedAmountVnd: number | null;
  actualAmountVnd: number | null;
  /** Vietnamese explanation; ids/amounts only, no PII. */
  detail: string;
}

export interface SettlementReconciliationReport {
  ordersChecked: number;
  linesChecked: number;
  matchedPayments: number;
  matchedRefunds: number;
  matchedFees: number;
  totals: {
    gatewayPaymentTotalVnd: number;
    internalCollectedTotalVnd: number;
    gatewayRefundTotalVnd: number;
    internalRefundTotalVnd: number;
    gatewayFeeTotalVnd: number;
    /** Service-fee snapshots of orders with a settled payment. */
    expectedFeeTotalVnd: number;
  };
  discrepancies: SettlementDiscrepancy[];
}

const COLLECTED = new Set(["PAID", "LATE_PAID", "REFUNDED"]);

/** Owner + action + severity per type: money/gateway → lead. */
const HANDLING: Record<
  SettlementDiscrepancyType,
  { ownerRole: SupportRole; action: string; severity: "high" | "medium"; short: string }
> = {
  INVALID_GATEWAY_LINE: { ownerRole: "support_lead", action: "ASK_GATEWAY_TO_RESEND_LINE", severity: "medium", short: "INV" },
  DUPLICATE_GATEWAY_LINE: { ownerRole: "support_lead", action: "CONFIRM_DUPLICATE_WITH_GATEWAY", severity: "high", short: "DUP" },
  GATEWAY_LINE_UNKNOWN_TRANSACTION: { ownerRole: "support_lead", action: "TRACE_UNKNOWN_GATEWAY_LINE", severity: "high", short: "UNK" },
  GATEWAY_REFERENCE_MISMATCH: { ownerRole: "support_lead", action: "VERIFY_GATEWAY_REFERENCE", severity: "high", short: "REF" },
  GATEWAY_CURRENCY_MISMATCH: { ownerRole: "support_lead", action: "VERIFY_SETTLEMENT_CURRENCY", severity: "high", short: "CUR" },
  GATEWAY_AMOUNT_MISMATCH: { ownerRole: "support_lead", action: "CLAIM_AMOUNT_DIFFERENCE", severity: "high", short: "AMT" },
  SETTLED_NOT_PAID: { ownerRole: "support_lead", action: "RECONCILE_TRANSACTION_STATE", severity: "high", short: "SNP" },
  PAID_NOT_SETTLED: { ownerRole: "support_lead", action: "CLAIM_MISSING_SETTLEMENT", severity: "high", short: "PNS" },
  ORDER_TOTAL_MISMATCH: { ownerRole: "support_lead", action: "VERIFY_ORDER_TOTAL_SNAPSHOT", severity: "high", short: "TOT" },
  REFUND_SETTLED_NOT_RECORDED: { ownerRole: "support_lead", action: "RECORD_OR_REVERSE_REFUND", severity: "high", short: "RSN" },
  REFUND_AMOUNT_MISMATCH: { ownerRole: "support_lead", action: "CLAIM_REFUND_DIFFERENCE", severity: "high", short: "RAM" },
  REFUND_NOT_SETTLED: { ownerRole: "support_lead", action: "CLAIM_MISSING_REFUND_SETTLEMENT", severity: "high", short: "RNS" },
  REFUND_EXCEEDS_PAID: { ownerRole: "support_lead", action: "STOP_AND_AUDIT_REFUNDS", severity: "high", short: "REX" },
  FEE_AMOUNT_MISMATCH: { ownerRole: "support_lead", action: "CLAIM_FEE_DIFFERENCE", severity: "medium", short: "FEE" },
  FEE_LINE_MISSING: { ownerRole: "support_lead", action: "CLAIM_MISSING_FEE_LINE", severity: "medium", short: "FMS" },
  PAID_WITHOUT_PNR: { ownerRole: "support", action: "REBOOK_OR_REFUND_ORDER", severity: "high", short: "PNR" },
  TICKETED_WITHOUT_DOCUMENTS: { ownerRole: "support", action: "RECONCILE_TICKETING_DOCUMENTS", severity: "high", short: "DOC" },
  DOCUMENTS_WITHOUT_TICKETED_ORDER: { ownerRole: "support", action: "RECONCILE_TICKETING_DOCUMENTS", severity: "high", short: "DWO" },
  REFUNDED_AFTER_TICKETING: { ownerRole: "support_lead", action: "VOID_OR_RECOVER_TICKET_VALUE", severity: "high", short: "RAT" },
};

interface TxIndex {
  order: SettlementOrderFacts;
  tx: SettlementTransactionFacts;
}

export function reconcileSettlement(
  orders: SettlementOrderFacts[],
  lines: GatewaySettlementLine[],
): SettlementReconciliationReport {
  const discrepancies: SettlementDiscrepancy[] = [];
  const seenKeys = new Set<string>();
  const add = (
    type: SettlementDiscrepancyType,
    keyParts: (string | number | null)[],
    fields: Partial<Omit<SettlementDiscrepancy, "referenceCode" | "type" | "severity" | "ownerRole" | "action">> & { detail: string },
  ) => {
    const key = [type, ...keyParts.map((p) => String(p ?? ""))].join("|");
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    const handling = HANDLING[type];
    const digest = createHash("sha256").update(key).digest("hex").slice(0, 10).toUpperCase();
    discrepancies.push({
      referenceCode: `REC-${handling.short}-${digest}`,
      type,
      severity: handling.severity,
      ownerRole: handling.ownerRole,
      action: handling.action,
      orderId: fields.orderId ?? null,
      orderCode: fields.orderCode ?? null,
      paymentTransactionId: fields.paymentTransactionId ?? null,
      gatewayTransactionId: fields.gatewayTransactionId ?? null,
      expectedAmountVnd: fields.expectedAmountVnd ?? null,
      actualAmountVnd: fields.actualAmountVnd ?? null,
      detail: fields.detail,
    });
  };

  const txById = new Map<string, TxIndex>();
  const txByGatewayId = new Map<string, TxIndex>();
  const refundByEvidenceRef = new Map<string, { order: SettlementOrderFacts; refund: SettlementRefundFacts }>();
  for (const order of orders) {
    for (const tx of order.transactions) {
      txById.set(tx.paymentTransactionId, { order, tx });
      if (tx.gatewayTransactionId) txByGatewayId.set(tx.gatewayTransactionId, { order, tx });
    }
    for (const refund of order.refunds) {
      refundByEvidenceRef.set(refund.evidenceRef, { order, refund });
    }
  }

  const totals = {
    gatewayPaymentTotalVnd: 0,
    internalCollectedTotalVnd: 0,
    gatewayRefundTotalVnd: 0,
    internalRefundTotalVnd: 0,
    gatewayFeeTotalVnd: 0,
    expectedFeeTotalVnd: 0,
  };
  for (const order of orders) {
    for (const tx of order.transactions) {
      if (COLLECTED.has(tx.status)) totals.internalCollectedTotalVnd += tx.amountVnd;
    }
    for (const refund of order.refunds) totals.internalRefundTotalVnd += refund.amountVnd;
  }

  let matchedPayments = 0;
  let matchedRefunds = 0;
  let matchedFees = 0;
  const seenLineKeys = new Set<string>();
  const paymentLineTxIds = new Set<string>();
  const refundLineEvidenceRefs = new Set<string>();
  const feeLineOrderIds = new Set<string>();
  const settledOrderIds = new Set<string>();

  lines.forEach((line, index) => {
    const validKind = line.kind === "PAYMENT" || line.kind === "REFUND" || line.kind === "FEE";
    const validAmount =
      Number.isSafeInteger(line.amountVnd) &&
      (line.kind === "FEE" ? line.amountVnd >= 0 : line.amountVnd > 0);
    if (
      !validKind || !validAmount ||
      typeof line.gatewayTransactionId !== "string" || line.gatewayTransactionId.trim() === "" ||
      typeof line.currency !== "string" || line.currency.trim() === ""
    ) {
      add("INVALID_GATEWAY_LINE", [index, line.kind, line.gatewayTransactionId, line.amountVnd], {
        gatewayTransactionId: typeof line.gatewayTransactionId === "string" ? line.gatewayTransactionId : null,
        detail: `Dòng đối soát cổng #${index} không hợp lệ (loại/số tiền/mã cổng/tiền tệ).`,
      });
      return;
    }

    const lineKey = `${line.kind}|${line.gatewayTransactionId}`;
    if (seenLineKeys.has(lineKey)) {
      add("DUPLICATE_GATEWAY_LINE", [line.kind, line.gatewayTransactionId], {
        gatewayTransactionId: line.gatewayTransactionId,
        paymentTransactionId: line.paymentTransactionId ?? null,
        actualAmountVnd: line.amountVnd,
        detail: `Cổng gửi trùng dòng ${line.kind} cho mã cổng ${line.gatewayTransactionId}.`,
      });
      return;
    }
    seenLineKeys.add(lineKey);

    if (line.kind === "PAYMENT") totals.gatewayPaymentTotalVnd += line.amountVnd;
    if (line.kind === "REFUND") totals.gatewayRefundTotalVnd += line.amountVnd;
    if (line.kind === "FEE") totals.gatewayFeeTotalVnd += line.amountVnd;

    // Resolve the internal transaction this line claims to belong to.
    const byId = line.paymentTransactionId ? txById.get(line.paymentTransactionId) : undefined;
    const byGateway = txByGatewayId.get(line.gatewayTransactionId);
    const found = byId ?? byGateway;

    if (line.currency !== "VND") {
      add("GATEWAY_CURRENCY_MISMATCH", [line.kind, line.gatewayTransactionId, line.currency], {
        orderId: found?.order.orderId ?? null,
        orderCode: found?.order.orderCode ?? null,
        paymentTransactionId: found?.tx.paymentTransactionId ?? line.paymentTransactionId ?? null,
        gatewayTransactionId: line.gatewayTransactionId,
        detail: `Dòng ${line.kind} mã cổng ${line.gatewayTransactionId} dùng tiền tệ ${line.currency}, kỳ vọng VND.`,
      });
    }

    if (line.kind === "REFUND" && line.refundEvidenceRef) {
      const rec = refundByEvidenceRef.get(line.refundEvidenceRef);
      if (!rec) {
        add("REFUND_SETTLED_NOT_RECORDED", [line.gatewayTransactionId, line.refundEvidenceRef], {
          gatewayTransactionId: line.gatewayTransactionId,
          paymentTransactionId: line.paymentTransactionId ?? null,
          actualAmountVnd: line.amountVnd,
          detail: `Cổng đã đối soát hoàn tiền theo bằng chứng ${line.refundEvidenceRef} nhưng nội bộ chưa ghi nhận khoản hoàn này.`,
        });
        return;
      }
      refundLineEvidenceRefs.add(line.refundEvidenceRef);
      if (line.amountVnd !== rec.refund.amountVnd) {
        add("REFUND_AMOUNT_MISMATCH", [line.gatewayTransactionId, line.refundEvidenceRef], {
          orderId: rec.order.orderId,
          orderCode: rec.order.orderCode,
          paymentTransactionId: rec.refund.paymentTransactionId,
          gatewayTransactionId: line.gatewayTransactionId,
          expectedAmountVnd: rec.refund.amountVnd,
          actualAmountVnd: line.amountVnd,
          detail: `Hoàn tiền cổng đối soát lệch số tiền đã ghi nhận cho đơn ${rec.order.orderCode}.`,
        });
      } else if (line.currency === "VND") {
        matchedRefunds += 1;
      }
      return;
    }

    if (!found) {
      add(
        line.kind === "REFUND" ? "REFUND_SETTLED_NOT_RECORDED" : "GATEWAY_LINE_UNKNOWN_TRANSACTION",
        [line.kind, line.gatewayTransactionId, line.paymentTransactionId ?? ""],
        {
          gatewayTransactionId: line.gatewayTransactionId,
          paymentTransactionId: line.paymentTransactionId ?? null,
          actualAmountVnd: line.amountVnd,
          detail: `Dòng ${line.kind} mã cổng ${line.gatewayTransactionId} không khớp giao dịch nội bộ nào.`,
        },
      );
      return;
    }
    const { order, tx } = found;

    // Only a PAYMENT line's gateway id is the transaction's gateway
    // reference; FEE/REFUND lines carry their own gateway ids.
    const referenceMismatch =
      line.kind === "PAYMENT" && byId !== undefined &&
      tx.gatewayTransactionId !== null &&
      tx.gatewayTransactionId !== line.gatewayTransactionId;
    if (referenceMismatch) {
      add("GATEWAY_REFERENCE_MISMATCH", [line.kind, tx.paymentTransactionId, line.gatewayTransactionId], {
        orderId: order.orderId,
        orderCode: order.orderCode,
        paymentTransactionId: tx.paymentTransactionId,
        gatewayTransactionId: line.gatewayTransactionId,
        detail: `Mã cổng trên dòng đối soát không khớp mã cổng đã lưu của giao dịch thuộc đơn ${order.orderCode}.`,
      });
    }

    if (line.kind === "PAYMENT") {
      if (paymentLineTxIds.has(tx.paymentTransactionId)) {
        add("DUPLICATE_GATEWAY_LINE", ["PAYMENT-TX", tx.paymentTransactionId], {
          orderId: order.orderId,
          orderCode: order.orderCode,
          paymentTransactionId: tx.paymentTransactionId,
          gatewayTransactionId: line.gatewayTransactionId,
          actualAmountVnd: line.amountVnd,
          detail: `Giao dịch thuộc đơn ${order.orderCode} có hơn một dòng đối soát thanh toán.`,
        });
        return;
      }
      paymentLineTxIds.add(tx.paymentTransactionId);
      settledOrderIds.add(order.orderId);
      let ok = line.currency === "VND" && !referenceMismatch;
      if (line.amountVnd !== tx.amountVnd) {
        ok = false;
        add("GATEWAY_AMOUNT_MISMATCH", [tx.paymentTransactionId, line.gatewayTransactionId], {
          orderId: order.orderId,
          orderCode: order.orderCode,
          paymentTransactionId: tx.paymentTransactionId,
          gatewayTransactionId: line.gatewayTransactionId,
          expectedAmountVnd: tx.amountVnd,
          actualAmountVnd: line.amountVnd,
          detail: `Số tiền cổng đối soát lệch số tiền giao dịch của đơn ${order.orderCode}.`,
        });
      }
      if (!COLLECTED.has(tx.status)) {
        ok = false;
        add("SETTLED_NOT_PAID", [tx.paymentTransactionId, line.gatewayTransactionId], {
          orderId: order.orderId,
          orderCode: order.orderCode,
          paymentTransactionId: tx.paymentTransactionId,
          gatewayTransactionId: line.gatewayTransactionId,
          expectedAmountVnd: tx.amountVnd,
          actualAmountVnd: line.amountVnd,
          detail: `Cổng đã đối soát thanh toán nhưng giao dịch của đơn ${order.orderCode} đang ở trạng thái ${tx.status}.`,
        });
      }
      if (ok) matchedPayments += 1;
    } else if (line.kind === "FEE") {
      if (feeLineOrderIds.has(order.orderId)) {
        add("DUPLICATE_GATEWAY_LINE", ["FEE-ORDER", order.orderId], {
          orderId: order.orderId,
          orderCode: order.orderCode,
          paymentTransactionId: tx.paymentTransactionId,
          gatewayTransactionId: line.gatewayTransactionId,
          actualAmountVnd: line.amountVnd,
          detail: `Đơn ${order.orderCode} có hơn một dòng đối soát phí.`,
        });
        return;
      }
      feeLineOrderIds.add(order.orderId);
      if (line.amountVnd !== order.serviceFeeVnd) {
        add("FEE_AMOUNT_MISMATCH", [order.orderId, line.gatewayTransactionId], {
          orderId: order.orderId,
          orderCode: order.orderCode,
          paymentTransactionId: tx.paymentTransactionId,
          gatewayTransactionId: line.gatewayTransactionId,
          expectedAmountVnd: order.serviceFeeVnd,
          actualAmountVnd: line.amountVnd,
          detail: `Phí cổng đối soát lệch phí dịch vụ khách đã chấp nhận của đơn ${order.orderCode}.`,
        });
      } else if (line.currency === "VND") {
        matchedFees += 1;
      }
    } else {
      // REFUND line without an evidence ref: match against the
      // transaction's recorded refunds as a whole.
      const recorded = order.refunds
        .filter((r) => r.paymentTransactionId === tx.paymentTransactionId)
        .reduce((sum, r) => sum + r.amountVnd, 0);
      if (recorded === 0) {
        add("REFUND_SETTLED_NOT_RECORDED", [line.gatewayTransactionId, tx.paymentTransactionId], {
          orderId: order.orderId,
          orderCode: order.orderCode,
          paymentTransactionId: tx.paymentTransactionId,
          gatewayTransactionId: line.gatewayTransactionId,
          actualAmountVnd: line.amountVnd,
          detail: `Cổng đã đối soát hoàn tiền cho đơn ${order.orderCode} nhưng nội bộ chưa ghi nhận khoản hoàn nào.`,
        });
      } else if (line.amountVnd !== recorded) {
        add("REFUND_AMOUNT_MISMATCH", [line.gatewayTransactionId, tx.paymentTransactionId], {
          orderId: order.orderId,
          orderCode: order.orderCode,
          paymentTransactionId: tx.paymentTransactionId,
          gatewayTransactionId: line.gatewayTransactionId,
          expectedAmountVnd: recorded,
          actualAmountVnd: line.amountVnd,
          detail: `Tổng hoàn cổng đối soát lệch tổng hoàn đã ghi nhận của đơn ${order.orderCode}.`,
        });
      } else if (line.currency === "VND") {
        matchedRefunds += 1;
        for (const r of order.refunds) {
          if (r.paymentTransactionId === tx.paymentTransactionId) {
            refundLineEvidenceRefs.add(r.evidenceRef);
          }
        }
      }
    }
  });

  // Internal-side checks: money/PNR/documents the gateway file and
  // the order record must agree on.
  for (const order of orders) {
    const collected = order.transactions.filter((t) => COLLECTED.has(t.status));
    const collectedTotal = collected.reduce((s, t) => s + t.amountVnd, 0);
    const refundedTotal = order.refunds.reduce((s, r) => s + r.amountVnd, 0);

    if (settledOrderIds.has(order.orderId)) {
      totals.expectedFeeTotalVnd += order.serviceFeeVnd;
      if (order.serviceFeeVnd > 0 && !feeLineOrderIds.has(order.orderId)) {
        add("FEE_LINE_MISSING", [order.orderId], {
          orderId: order.orderId,
          orderCode: order.orderCode,
          expectedAmountVnd: order.serviceFeeVnd,
          detail: `Đơn ${order.orderCode} đã đối soát thanh toán nhưng chưa có dòng đối soát phí.`,
        });
      }
    }

    for (const tx of collected) {
      if (!paymentLineTxIds.has(tx.paymentTransactionId)) {
        add("PAID_NOT_SETTLED", [tx.paymentTransactionId], {
          orderId: order.orderId,
          orderCode: order.orderCode,
          paymentTransactionId: tx.paymentTransactionId,
          gatewayTransactionId: tx.gatewayTransactionId,
          expectedAmountVnd: tx.amountVnd,
          detail: `Giao dịch đã thu tiền của đơn ${order.orderCode} chưa xuất hiện trong đối soát cổng.`,
        });
      }
      if (tx.amountVnd !== order.totalPriceVnd) {
        add("ORDER_TOTAL_MISMATCH", [tx.paymentTransactionId], {
          orderId: order.orderId,
          orderCode: order.orderCode,
          paymentTransactionId: tx.paymentTransactionId,
          gatewayTransactionId: tx.gatewayTransactionId,
          expectedAmountVnd: order.totalPriceVnd,
          actualAmountVnd: tx.amountVnd,
          detail: `Số tiền giao dịch lệch tổng tiền đơn ${order.orderCode} đã chốt với khách.`,
        });
      }
    }

    for (const refund of order.refunds) {
      if (!refundLineEvidenceRefs.has(refund.evidenceRef)) {
        add("REFUND_NOT_SETTLED", [refund.evidenceRef], {
          orderId: order.orderId,
          orderCode: order.orderCode,
          paymentTransactionId: refund.paymentTransactionId,
          expectedAmountVnd: refund.amountVnd,
          detail: `Khoản hoàn đã ghi nhận của đơn ${order.orderCode} (bằng chứng ${refund.evidenceRef}) chưa xuất hiện trong đối soát cổng.`,
        });
      }
    }
    if (refundedTotal > collectedTotal) {
      add("REFUND_EXCEEDS_PAID", [order.orderId], {
        orderId: order.orderId,
        orderCode: order.orderCode,
        expectedAmountVnd: collectedTotal,
        actualAmountVnd: refundedTotal,
        detail: `Tổng hoàn của đơn ${order.orderCode} vượt tổng tiền đã thu.`,
      });
    }

    const refundable = Math.max(0, collectedTotal - refundedTotal);
    if (refundable > 0 && order.status !== "TICKETED" && order.pnrMasked === null) {
      add("PAID_WITHOUT_PNR", [order.orderId], {
        orderId: order.orderId,
        orderCode: order.orderCode,
        expectedAmountVnd: refundable,
        detail: `Đơn ${order.orderCode} đã thu tiền nhưng chưa có mã đặt chỗ của hãng.`,
      });
    }
    if (order.status === "TICKETED" && order.documentsMasked.length === 0) {
      add("TICKETED_WITHOUT_DOCUMENTS", [order.orderId], {
        orderId: order.orderId,
        orderCode: order.orderCode,
        detail: `Đơn ${order.orderCode} ở trạng thái đã xuất vé nhưng không có chứng từ vé.`,
      });
    }
    if (order.status !== "TICKETED" && order.documentsMasked.length > 0) {
      add("DOCUMENTS_WITHOUT_TICKETED_ORDER", [order.orderId], {
        orderId: order.orderId,
        orderCode: order.orderCode,
        detail: `Đơn ${order.orderCode} có chứng từ vé nhưng trạng thái đơn chưa phải đã xuất vé.`,
      });
    }
    if (order.status === "TICKETED" && collectedTotal > 0 && refundedTotal >= collectedTotal) {
      add("REFUNDED_AFTER_TICKETING", [order.orderId], {
        orderId: order.orderId,
        orderCode: order.orderCode,
        expectedAmountVnd: collectedTotal,
        actualAmountVnd: refundedTotal,
        detail: `Đơn ${order.orderCode} đã xuất vé nhưng đã hoàn toàn bộ tiền đã thu.`,
      });
    }
  }

  discrepancies.sort(
    (a, b) =>
      a.type.localeCompare(b.type) || a.referenceCode.localeCompare(b.referenceCode),
  );

  return {
    ordersChecked: orders.length,
    linesChecked: lines.length,
    matchedPayments,
    matchedRefunds,
    matchedFees,
    totals,
    discrepancies,
  };
}
