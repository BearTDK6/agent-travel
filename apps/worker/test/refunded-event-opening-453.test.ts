import { describe, expect, it } from "vitest";
import { renderNotification } from "../src/notify.js";

/**
 * #453 (#171): ORDER_PARTIAL / SCHEDULE_CHANGED / PRICE_MISMATCH
 * emails queued before a recorded refund carry the refund
 * subject (#379), the refund line + do-not-fly guard (#403) and
 * drop the follow-up when fully recorded (#391), but the opening
 * still read as a still-usable state ("one leg held", new
 * departure time, confirmed price) without naming the refund —
 * the same gap #451 fixed for TICKET_ISSUED and #401 for
 * PROVIDER_PAID_HELD. With a recorded refund (either rail,
 * partial or full) the opening names it; no refund keeps the
 * prior wording; the gateway rail never claims the agency holds
 * the money.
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
const kinds = ["ORDER_PARTIAL", "SCHEDULE_CHANGED", "PRICE_MISMATCH"] as const;

describe("#453 partial/schedule/price opening follows recorded refund", () => {
  it.each([
    ["agency partial", agencyPartial],
    ["agency full", agencyFull],
    ["gateway partial", gatewayPartial],
    ["gateway full", gatewayFull],
  ] as const)("%s: opening names the recorded refund on every kind",
    (_case, payload) => {
      for (const kind of kinds) {
        const { body } = renderNotification(kind, payload, brand);
        expect(body.split("\n")[0])
          .toContain("đã có khoản hoàn được ghi nhận");
      }
    });

  it.each([
    ["agency", agencyPartial],
    ["gateway", gatewayPartial],
  ] as const)("partial (%s): guard kept, no new-trip invite",
    (_rail, payload) => {
      for (const kind of kinds) {
        const { body } = renderNotification(kind, payload, brand);
        expect(body).toContain(
          "chưa dựa vào đơn này để làm thủ tục bay");
        expect(body).toContain("KHÔNG thanh toán lại");
        expect(body).not.toContain("đặt lại chuyến mới");
      }
    });

  it("gateway refund never claims the agency holds the money", () => {
    for (const kind of kinds) {
      const { body } = renderNotification(kind, gatewayPartial, brand);
      expect(body).toContain("qua cổng thanh toán");
      expect(body).not.toContain("hoàn thủ công qua agency");
    }
  });

  it("no refund recorded: prior openings unchanged", () => {
    const partial = renderNotification(
      "ORDER_PARTIAL", { ...base, providerPaid: true }, brand).body;
    expect(partial.split("\n")[0]).toContain("mới giữ được một chiều");
    const schedule = renderNotification(
      "SCHEDULE_CHANGED", { ...base, providerPaid: true }, brand).body;
    expect(schedule.split("\n")[0]).toContain("thay đổi giờ khởi hành");
    const price = renderNotification(
      "PRICE_MISMATCH", { ...base, providerPaid: true }, brand).body;
    expect(price.split("\n")[0]).toContain("khác với tổng tiền");
    for (const body of [partial, schedule, price]) {
      expect(body).not.toContain("khoản hoàn được ghi nhận");
    }
  });
});
