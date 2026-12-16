import { describe, expect, it } from "vitest";
import { renderNotification } from "../src/notify.js";

/**
 * #469 (#171): with a partial recorded refund, the manual line in
 * worker emails still read "Nếu cần hủy/hoàn hoặc xử lý chênh
 * lệch..." — inviting a fresh cancel/refund request while the
 * refund is already being processed, contradicting the remaining-
 * refund follow-ups (#465/#467) and the do-not-rebook guard.
 * Partial (either rail): the manual line names the remaining
 * refund instead. Full: no manual line. No refund: prior wording.
 */

const brand = { brandName: "Muse Travel", supportChannelLabel: "Hỗ trợ Muse" };
const base = {
  maskedOrderCode: "OTA•••69",
  route: "HAN → SGN",
  departureAt: "2026-12-22T08:00:00+07:00",
  totalPriceVnd: 970_181,
  holdUntil: null,
};
const agencyPartial = {
  ...base, providerPaid: true,
  agencyRefundedTotalVnd: 400_000, agencyRefundFullyRecorded: false,
};
const agencyFull = {
  ...base, providerPaid: true,
  agencyRefundedTotalVnd: 970_181, agencyRefundFullyRecorded: true,
};
const gatewayPartial = {
  ...base, recordedPayment: true,
  gatewayRefundedTotalVnd: 400_000, gatewayRefundFullyRecorded: false,
};
const gatewayFull = {
  ...base, recordedPayment: true,
  gatewayRefundedTotalVnd: 970_181, gatewayRefundFullyRecorded: true,
};
const kinds = [
  "ORDER_HELD", "AWAITING_PAYMENT_QR", "PROVIDER_PAID_HELD",
  "PROVIDER_PAID_NOT_HELD", "HOLD_EXPIRY_REMINDER", "ORDER_REJECTED",
  "ORDER_PARTIAL", "SCHEDULE_CHANGED", "PRICE_MISMATCH", "ORDER_EXPIRED",
] as const;

describe("#469 partial-refund manual line", () => {
  it("partial agency: remaining refund via agency, no fresh invite", () => {
    for (const kind of kinds) {
      const { body } = renderNotification(kind, agencyPartial, brand);
      expect(body, kind).toContain(
        "Phần hoàn còn lại được xử lý thủ công qua agency");
      expect(body, kind).not.toContain("Nếu cần hủy/hoàn");
      expect(body, kind).toContain("KHÔNG thanh toán lại");
      expect(body, kind).toContain("chưa đặt lại");
      expect(body, kind).not.toContain("đặt lại chuyến mới");
    }
  });

  it("partial gateway: remaining refund manual, never agency-held", () => {
    for (const kind of kinds) {
      const { body } = renderNotification(kind, gatewayPartial, brand);
      expect(body, kind).toContain(
        "Phần hoàn còn lại được bộ phận hỗ trợ xử lý thủ công");
      expect(body, kind).not.toContain("Nếu cần hủy/hoàn");
      expect(body, kind).not.toContain("thủ công qua agency");
      expect(body, kind).toContain("KHÔNG thanh toán lại");
      expect(body, kind).toContain("chưa đặt lại");
    }
  });

  it.each([
    ["agency", agencyFull],
    ["gateway", gatewayFull],
  ] as const)("full (%s): no manual line, new trip allowed",
    (_rail, payload) => {
      for (const kind of kinds) {
        const { body } = renderNotification(kind, payload, brand);
        expect(body, kind).not.toContain("Phần hoàn còn lại được");
        expect(body, kind).not.toContain("Nếu cần hủy/hoàn");
        expect(body, kind).toContain("đặt lại chuyến mới");
      }
    });

  it("no refund recorded: prior manual wording unchanged", () => {
    // ORDER_HELD / AWAITING_PAYMENT_QR / HOLD_EXPIRY_REMINDER only
    // render the manual line on the recorded-refund branch.
    for (const kind of kinds.filter(
      (k) => k !== "ORDER_HELD" && k !== "AWAITING_PAYMENT_QR" &&
        k !== "HOLD_EXPIRY_REMINDER")) {
      const { body } = renderNotification(
        kind, { ...base, providerPaid: true }, brand);
      expect(body, kind).toContain("Nếu cần hủy/hoàn");
      expect(body, kind).not.toContain("Phần hoàn còn lại được");
    }
  });
});
