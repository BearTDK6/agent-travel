import { describe, expect, it } from "vitest";
import { renderNotification } from "../src/notify.js";

/**
 * #391 (#171): SCHEDULE_CHANGED / PRICE_MISMATCH emails queued
 * before a refund was fully recorded still carried their old
 * follow-up line after the recorded-refund line (#361/#383) —
 * "support will contact you to confirm the new departure time" /
 * "support is checking the fare difference" on an order whose
 * refund line already says to book a new trip. Fully recorded
 * (either rail) drops the follow-up; no-refund keeps it,
 * channel-true, with no bank-arrival promise. #465 supersedes
 * the partial case: the follow-up is about the remaining
 * refund, never confirming the new time / checking the fare
 * difference.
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

describe("#391 schedule/price email follow-up follows recorded refund", () => {
  it.each([
    ["agency", agencyFull, "hoàn thủ công qua agency"],
    ["gateway", gatewayFull, "qua cổng thanh toán đã được ghi nhận hoàn"],
  ] as const)("SCHEDULE_CHANGED fully refunded (%s): no confirm-new-time line",
    (_rail, payload, refundWording) => {
      const { body } = renderNotification("SCHEDULE_CHANGED", payload, brand);
      expect(body).toContain(refundWording);
      expect(body).toContain("đặt lại chuyến mới");
      expect(body).not.toContain("xác nhận giờ bay mới");
      expect(body).not.toContain("Nếu cần hủy/hoàn");
    });

  it.each([
    ["agency", agencyFull, "hoàn thủ công qua agency"],
    ["gateway", gatewayFull, "qua cổng thanh toán đã được ghi nhận hoàn"],
  ] as const)("PRICE_MISMATCH fully refunded (%s): no difference-check line",
    (_rail, payload, refundWording) => {
      const { body } = renderNotification("PRICE_MISMATCH", payload, brand);
      expect(body).toContain(refundWording);
      expect(body).toContain("đặt lại chuyến mới");
      expect(body).not.toContain("kiểm tra chênh lệch");
      expect(body).not.toContain("thanh toán thêm phần chênh lệch");
      expect(body).not.toContain("Nếu cần hủy/hoàn");
    });

  it.each([
    ["agency", agencyPartial],
    ["gateway", gatewayPartial],
  ] as const)("partial refund (%s) follow-up is about the remaining refund (#465)",
    (_rail, payload) => {
      const schedule = renderNotification("SCHEDULE_CHANGED", payload, brand);
      expect(schedule.body).toContain("phần hoàn còn lại");
      expect(schedule.body).not.toContain("xác nhận giờ bay mới");
      expect(schedule.body).not.toContain("đặt lại chuyến mới");
      const price = renderNotification("PRICE_MISMATCH", payload, brand);
      expect(price.body).toContain("phần hoàn còn lại");
      expect(price.body).not.toContain("kiểm tra chênh lệch");
      expect(price.body).not.toContain("đặt lại chuyến mới");
    });

  it("no refund recorded: follow-up lines unchanged", () => {
    const schedule = renderNotification("SCHEDULE_CHANGED",
      { ...base, providerPaid: true }, brand);
    expect(schedule.body).toContain("xác nhận giờ bay mới");
    expect(schedule.body).not.toContain("ghi nhận hoàn");
    const price = renderNotification("PRICE_MISMATCH",
      { ...base, recordedPayment: true }, brand);
    expect(price.body).toContain("kiểm tra chênh lệch");
    expect(price.body).not.toContain("ghi nhận hoàn");
  });
});
