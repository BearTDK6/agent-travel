import { describe, expect, it } from "vitest";
import { renderNotification } from "../src/notify.js";

/**
 * #463 (#171): the remaining email kinds (reminder / rejected /
 * partial / schedule / price / expired) queued before a partial
 * recorded refund had no OTP lookup line, while PROVIDER_PAID_*
 * (#459) and ORDER_HELD / AWAITING_PAYMENT_QR (#461) keep it
 * reference-only for the refund status. Partial: lookup is
 * reference-only, never an invitation to fly on the code. Full:
 * no lookup invite, new trip allowed. No refund: prior wording
 * unchanged (no lookup line added).
 */

const brand = { brandName: "Muse Travel", supportChannelLabel: "Hỗ trợ Muse" };
const base = {
  maskedOrderCode: "OTA•••63",
  route: "HAN → SGN",
  departureAt: "2026-12-22T08:00:00+07:00",
  totalPriceVnd: 970_181,
  holdUntil: "2026-12-22T07:00:00+07:00",
};
const agencyFull = {
  ...base, providerPaid: true,
  agencyRefundedTotalVnd: 970_181, agencyRefundFullyRecorded: true,
};
const agencyPartial = {
  ...base, providerPaid: true,
  agencyRefundedTotalVnd: 400_000, agencyRefundFullyRecorded: false,
};
const gatewayFull = {
  ...base, recordedPayment: true,
  gatewayRefundedTotalVnd: 970_181, gatewayRefundFullyRecorded: true,
};
const gatewayPartial = {
  ...base, recordedPayment: true,
  gatewayRefundedTotalVnd: 400_000, gatewayRefundFullyRecorded: false,
};
const kinds = [
  "HOLD_EXPIRY_REMINDER", "ORDER_REJECTED", "ORDER_PARTIAL",
  "SCHEDULE_CHANGED", "PRICE_MISMATCH", "ORDER_EXPIRED",
] as const;

describe("#463 remaining email OTP lookup line follows recorded refund", () => {
  it.each([
    ["agency", agencyPartial],
    ["gateway", gatewayPartial],
  ] as const)("partial (%s): lookup reference-only, guard kept",
    (_rail, payload) => {
      for (const kind of kinds) {
        const { body } = renderNotification(kind, payload, brand);
        expect(body, kind).toContain(
          "tra cứu đơn và xác thực OTP chỉ để đối chiếu trạng thái hoàn");
        expect(body, kind).toContain(
          "không dùng mã đặt chỗ của đơn này để làm thủ tục bay");
        expect(body, kind).toContain("KHÔNG thanh toán lại");
        expect(body, kind).toContain("chưa đặt lại");
        expect(body, kind).not.toContain("đặt lại chuyến mới");
        expect(body, kind).not.toContain("Mã đặt chỗ đầy đủ chỉ hiển thị");
      }
    });

  it.each([
    ["agency", agencyFull],
    ["gateway", gatewayFull],
  ] as const)("full (%s): no OTP lookup invite, new trip allowed",
    (_rail, payload) => {
      for (const kind of kinds) {
        const { body } = renderNotification(kind, payload, brand);
        expect(body, kind).not.toContain("xác thực OTP");
        expect(body, kind).toContain("đặt lại chuyến mới");
      }
    });

  it("gateway refund never claims the agency holds the money", () => {
    for (const payload of [gatewayPartial, gatewayFull]) {
      for (const kind of kinds) {
        const { body } = renderNotification(kind, payload, brand);
        expect(body, kind).toContain("qua cổng thanh toán");
        expect(body, kind).not.toContain("hoàn thủ công qua agency");
      }
    }
  });

  it("no refund recorded: no lookup line added, prior wording kept", () => {
    for (const kind of kinds) {
      const { body } = renderNotification(kind, base, brand);
      expect(body, kind).not.toContain("chỉ để đối chiếu trạng thái hoàn");
      expect(body, kind).not.toContain("khoản hoàn được ghi nhận");
    }
    const reminder = renderNotification(
      "HOLD_EXPIRY_REMINDER", base, brand).body;
    expect(reminder).toContain("Thanh toán ngay để giữ chỗ");
  });
});
