import { describe, expect, it } from "vitest";
import { renderNotification } from "../src/notify.js";

/**
 * #393 (#171): ORDER_REJECTED / ORDER_PARTIAL / ORDER_EXPIRED
 * emails queued before a refund was fully recorded still promised
 * "support will contact you about the paid amount" after the
 * recorded-refund line (#361/#383) that already says to book a new
 * trip — the same leftover #391 removed from SCHEDULE_CHANGED /
 * PRICE_MISMATCH. Fully recorded (either rail) drops the follow-up;
 * partial and no-refund keep it, with no bank-arrival promise.
 */

const brand = { brandName: "Muse Travel", supportChannelLabel: "Hỗ trợ Muse" };
const base = {
  maskedOrderCode: "OTA•••56",
  route: "HAN → SGN",
  departureAt: "2026-12-22T08:00:00+07:00",
  totalPriceVnd: 970_181,
  holdUntil: null,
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
const kinds = ["ORDER_REJECTED", "ORDER_PARTIAL", "ORDER_EXPIRED"] as const;

describe("#393 rejected/partial/expired email follow-up follows recorded refund", () => {
  it.each([
    ["agency", agencyFull, "hoàn thủ công qua agency"],
    ["gateway", gatewayFull, "qua cổng thanh toán đã được ghi nhận hoàn"],
  ] as const)("fully refunded (%s): no support follow-up on any kind",
    (_rail, payload, refundWording) => {
      for (const kind of kinds) {
        const { body } = renderNotification(kind, payload, brand);
        expect(body).toContain(refundWording);
        expect(body).toContain("đặt lại chuyến mới");
        expect(body).not.toContain("liên hệ với bạn về khoản đã thanh toán");
        expect(body).not.toContain("đang xử lý và sẽ liên hệ");
        expect(body).not.toContain("Nếu cần hủy/hoàn");
      }
    });

  it.each([
    ["agency", agencyPartial],
    ["gateway", gatewayPartial],
  ] as const)("partial refund (%s) keeps the follow-up on every kind",
    (_rail, payload) => {
      for (const kind of kinds) {
        const { body } = renderNotification(kind, payload, brand);
        expect(body).toContain("sẽ liên hệ với bạn");
        expect(body).not.toContain("đặt lại chuyến mới");
      }
    });

  it("no refund recorded: follow-up lines unchanged", () => {
    for (const kind of kinds) {
      const { body } = renderNotification(
        kind, { ...base, providerPaid: true }, brand);
      expect(body).toContain("sẽ liên hệ với bạn");
      expect(body).not.toContain("ghi nhận hoàn");
    }
  });

  it("unpaid: no paid-amount follow-up appears", () => {
    const rejected = renderNotification("ORDER_REJECTED", base, brand);
    expect(rejected.body).toContain("Bạn chưa bị thu tiền");
    const expired = renderNotification("ORDER_EXPIRED", base, brand);
    expect(expired.body).toContain("đặt lại chuyến mới");
    expect(expired.body).not.toContain("khoản đã thanh toán");
  });
});
