import { describe, expect, it } from "vitest";
import { confirmationView } from "../src/logic.js";
import type { OrderConfirmationSummary } from "../src/types.js";

/** #421 (OTA-171): the confirmation panel detail must follow a
 *  recorded refund like the banner (#413) / API (#409) / email
 *  (#405): full refund warns not to fly on the ticket/order and
 *  allows a new trip; partial warns not to fly yet and keeps the
 *  do-not-rebook guard. Channel wording stays true. */

const summary = (
  overrides: Partial<OrderConfirmationSummary> = {},
): OrderConfirmationSummary => ({
  stage: "awaiting-payment",
  payment: null,
  refundedTotalVnd: 0,
  ticketingStatus: "not-started",
  documents: [],
  ...overrides,
});
const paid = {
  status: "PAID" as const, amountVnd: 1_040_000, currency: "VND" as const,
  expiresAt: "2026-12-12T06:00:00.000Z", resultAt: "2026-12-12T05:30:00.000Z",
};

describe("confirmationView recorded refund (#421)", () => {
  it("full gateway refund on a ticketed order: not to fly, rebook ok", () => {
    const view = confirmationView(summary({
      stage: "refunded", payment: { ...paid, status: "REFUNDED" },
      refundedTotalVnd: paid.amountVnd, ticketingStatus: "ticketed",
    }), "TICKETED");
    expect(view?.detail).toContain("không dựa vào vé/đơn này để làm thủ tục bay");
    expect(view?.detail).toContain("không thanh toán lại cho đơn này");
    expect(view?.detail).toContain("đặt chuyến mới");
    expect(view?.detail).not.toContain("agency");
    expect(view?.detail).not.toContain("đã về tài khoản");
  });

  it("full agency refund before ticketing: order/code wording", () => {
    const view = confirmationView(summary({
      stage: "refunded", payment: paid,
      refundedTotalVnd: paid.amountVnd, agencyRefundedTotalVnd: paid.amountVnd,
    }), "HELD");
    expect(view?.detail).toContain("hoàn thủ công qua agency");
    expect(view?.detail).toContain(
      "không dựa vào đơn/mã đặt chỗ này để làm thủ tục bay");
    expect(view?.detail).toContain("đặt chuyến mới");
    // The agency copy already carries the do-not-pay line once.
    expect(view?.detail.match(/không thanh toán lại/g)).toHaveLength(1);
  });

  it("partial refund (both rails) on ticketed: not yet, no rebook invite", () => {
    for (const agencyRefundedTotalVnd of [undefined, 400_000]) {
      const view = confirmationView(summary({
        stage: "refund-processing", payment: paid,
        refundedTotalVnd: 400_000, ticketingStatus: "ticketed",
        agencyRefundedTotalVnd,
      }), "TICKETED");
      expect(view?.detail).toContain(
        "chưa dựa vào vé/đơn này để làm thủ tục bay");
      expect(view?.detail).toContain("chưa đặt lại cho tới khi bộ phận hỗ trợ xác nhận");
      expect(view?.detail).not.toContain("đặt chuyến mới");
      if (!agencyRefundedTotalVnd) {
        expect(view?.detail).not.toContain("agency");
      }
    }
  });

  it("partial refund before ticketing: order/code wording", () => {
    const view = confirmationView(summary({
      stage: "refund-processing", payment: paid, refundedTotalVnd: 400_000,
    }), "HELD");
    expect(view?.detail).toContain(
      "chưa dựa vào đơn/mã đặt chỗ này để làm thủ tục bay");
  });

  it("non-refund stages keep prior detail", () => {
    const ticketed = confirmationView(summary({
      stage: "ticketed", payment: paid, ticketingStatus: "ticketed",
    }), "TICKETED");
    expect(ticketed?.detail).not.toContain("dựa vào");
    expect(ticketed?.detail).toContain("không tạo liên kết công khai");
    const received = confirmationView(summary({
      stage: "payment-received", payment: paid,
    }), "HELD");
    expect(received?.detail).not.toContain("dựa vào");
  });
});
