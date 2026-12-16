import { describe, expect, it } from "vitest";
import { renderNotification } from "../src/notify.js";

/**
 * #465 (#171): SCHEDULE_CHANGED / PRICE_MISMATCH emails queued
 * before a partial recorded refund kept their old follow-up
 * (#391 only dropped it when fully recorded) — "support will
 * contact you to confirm the new departure time" reads as still
 * flying this order, and "support is checking the fare
 * difference" reads as a sum still to settle, while the only
 * open item is the remaining refund. Partial (either rail):
 * follow-up names the remaining refund, guards kept. Full: no
 * follow-up, new trip allowed. No refund: prior wording kept.
 */

const brand = { brandName: "Muse Travel", supportChannelLabel: "Hỗ trợ Muse" };
const base = {
  maskedOrderCode: "OTA•••65",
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
const kinds = ["SCHEDULE_CHANGED", "PRICE_MISMATCH"] as const;

describe("#465 schedule/price partial-refund follow-up", () => {
  it.each([
    ["agency", agencyPartial],
    ["gateway", gatewayPartial],
  ] as const)("partial (%s): follow-up about remaining refund, guards kept",
    (_rail, payload) => {
      for (const kind of kinds) {
        const { body } = renderNotification(kind, payload, brand);
        expect(body, kind).toContain(
          "Bộ phận hỗ trợ sẽ liên hệ với bạn về phần hoàn còn lại");
        expect(body, kind).not.toContain("xác nhận giờ bay mới");
        expect(body, kind).not.toContain("kiểm tra chênh lệch");
        expect(body, kind).not.toContain("thanh toán thêm phần chênh lệch");
        expect(body, kind).toContain("KHÔNG thanh toán lại");
        expect(body, kind).toContain("chưa đặt lại");
        expect(body, kind).not.toContain("đặt lại chuyến mới");
      }
      const price = renderNotification("PRICE_MISMATCH", payload, brand);
      expect(price.body).toContain(
        "không thanh toán thêm bất kỳ khoản nào cho đơn này");
    });

  it.each([
    ["agency", agencyFull],
    ["gateway", gatewayFull],
  ] as const)("full (%s): no follow-up, new trip allowed",
    (_rail, payload) => {
      for (const kind of kinds) {
        const { body } = renderNotification(kind, payload, brand);
        expect(body, kind).not.toContain("phần hoàn còn lại");
        expect(body, kind).not.toContain("xác nhận giờ bay mới");
        expect(body, kind).not.toContain("kiểm tra chênh lệch");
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

  it("no refund recorded: prior follow-up wording unchanged", () => {
    const schedule = renderNotification("SCHEDULE_CHANGED",
      { ...base, providerPaid: true }, brand);
    expect(schedule.body).toContain("xác nhận giờ bay mới");
    expect(schedule.body).not.toContain("phần hoàn còn lại");
    const price = renderNotification("PRICE_MISMATCH",
      { ...base, recordedPayment: true }, brand);
    expect(price.body).toContain("kiểm tra chênh lệch");
    expect(price.body).toContain("không thanh toán thêm phần chênh lệch");
    expect(price.body).not.toContain("phần hoàn còn lại");
  });
});
