import { describe, expect, it } from "vitest";
import { renderNotification } from "../src/notify.js";

/**
 * #467 (#171): ORDER_REJECTED / ORDER_PARTIAL / ORDER_EXPIRED
 * emails queued before a partial recorded refund kept their old
 * follow-up (#393 only dropped it when fully recorded) —
 * "support will contact you about the paid amount" and the vague
 * "support is processing and will contact you" leave the open
 * item unnamed, while the only open item is the remaining
 * refund (#465 fixed the same leftover for SCHEDULE_CHANGED /
 * PRICE_MISMATCH). Partial (either rail): follow-up names the
 * remaining refund, guards kept. Full: no follow-up, new trip
 * allowed. No refund: prior wording kept.
 */

const brand = { brandName: "Muse Travel", supportChannelLabel: "Hỗ trợ Muse" };
const base = {
  maskedOrderCode: "OTA•••67",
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

describe("#467 rejected/partial/expired partial-refund follow-up", () => {
  it.each([
    ["agency", agencyPartial],
    ["gateway", gatewayPartial],
  ] as const)("partial (%s): follow-up about remaining refund, guards kept",
    (_rail, payload) => {
      for (const kind of kinds) {
        const { body } = renderNotification(kind, payload, brand);
        expect(body, kind).toContain(
          "Bộ phận hỗ trợ sẽ liên hệ với bạn về phần hoàn còn lại");
        expect(body, kind).not.toContain(
          "liên hệ với bạn về khoản đã thanh toán");
        expect(body, kind).not.toContain(
          "Bộ phận hỗ trợ đang xử lý và sẽ liên hệ với bạn.");
        expect(body, kind).toContain("KHÔNG thanh toán lại");
        expect(body, kind).toContain("chưa đặt lại");
        expect(body, kind).not.toContain("đặt lại chuyến mới");
      }
    });

  it.each([
    ["agency", agencyFull],
    ["gateway", gatewayFull],
  ] as const)("full (%s): no follow-up, new trip allowed",
    (_rail, payload) => {
      for (const kind of kinds) {
        const { body } = renderNotification(kind, payload, brand);
        expect(body, kind).not.toContain("phần hoàn còn lại");
        expect(body, kind).not.toContain(
          "liên hệ với bạn về khoản đã thanh toán");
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
    for (const kind of kinds) {
      const { body } = renderNotification(
        kind, { ...base, providerPaid: true }, brand);
      expect(body, kind).toContain("sẽ liên hệ với bạn");
      expect(body, kind).not.toContain("phần hoàn còn lại");
    }
    const rejected = renderNotification(
      "ORDER_REJECTED", { ...base, providerPaid: true }, brand);
    expect(rejected.body).toContain(
      "liên hệ với bạn về khoản đã thanh toán");
  });
});
