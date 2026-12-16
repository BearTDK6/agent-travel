import { describe, expect, it } from "vitest";
import { renderNotification } from "../src/notify.js";

/**
 * #473 (#171): refund-recorded emails still printed a bare
 * "Tổng tiền: …" line, readable as an amount still due even
 * though the guard says never pay again. With a recorded refund
 * (partial/full, either rail) the total is reference-only and
 * explicitly not an amount to pay. No refund: prior wording.
 */

const brand = { brandName: "Muse Travel", supportChannelLabel: "Hỗ trợ Muse" };
const base = {
  maskedOrderCode: "OTA•••73",
  route: "HAN → SGN",
  departureAt: "2026-12-22T08:00:00+07:00",
  totalPriceVnd: 970_181,
  holdUntil: null,
  documentsMasked: ["***1234"],
};
const link = {
  link: "https://example.invalid/itinerary/token",
  expiresAt: "2026-12-23T08:00:00+07:00",
};
const kinds = [
  "ORDER_HELD", "AWAITING_PAYMENT_QR", "PROVIDER_PAID_HELD",
  "PROVIDER_PAID_NOT_HELD", "HOLD_EXPIRY_REMINDER", "TICKET_ISSUED",
] as const;
const refunded = {
  "agency partial": {
    ...base, providerPaid: true,
    agencyRefundedTotalVnd: 400_000, agencyRefundFullyRecorded: false,
  },
  "agency full": {
    ...base, providerPaid: true,
    agencyRefundedTotalVnd: 970_181, agencyRefundFullyRecorded: true,
  },
  "gateway partial": {
    ...base, recordedPayment: true,
    gatewayRefundedTotalVnd: 400_000, gatewayRefundFullyRecorded: false,
  },
  "gateway full": {
    ...base, recordedPayment: true,
    gatewayRefundedTotalVnd: 970_181, gatewayRefundFullyRecorded: true,
  },
} as const;

describe("#473 refunded email total line is reference-only", () => {
  it.each(Object.entries(refunded))(
    "%s: every total-bearing kind marks the total reference-only",
    (_label, payload) => {
      for (const kind of kinds) {
        const { body } = renderNotification(kind, payload, brand, link);
        expect(body, kind).toContain(
          "Tổng tiền của đơn (chỉ để đối chiếu, không phải khoản " +
          "cần thanh toán): 970.181đ.");
        expect(body, kind).not.toContain("\nTổng tiền: 970.181đ.");
      }
    });

  it("gateway refund never claims the agency holds the money", () => {
    const { body } = renderNotification(
      "ORDER_HELD", refunded["gateway partial"], brand, link);
    expect(body).not.toContain("thủ công qua agency");
  });

  it("no refund recorded: prior total wording unchanged", () => {
    for (const kind of kinds) {
      const { body } = renderNotification(
        kind, { ...base, providerPaid: true }, brand, link);
      expect(body, kind).toContain(kind === "AWAITING_PAYMENT_QR"
        ? "Tổng tiền của đơn: 970.181đ."
        : "Tổng tiền: 970.181đ.");
      expect(body, kind).not.toContain("chỉ để đối chiếu, không phải khoản");
    }
  });
});
