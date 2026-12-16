import { describe, expect, it } from "vitest";
import { renderNotification } from "../src/notify.js";

/**
 * #403 (#171): ORDER_PARTIAL / SCHEDULE_CHANGED / PRICE_MISMATCH
 * emails queued before a refund was recorded still opened with a
 * still-usable state ("one leg held", new departure time,
 * confirmed price) with no warning not to fly on the order —
 * unlike ORDER_HELD / PROVIDER_PAID_* (#401) and TICKET_ISSUED
 * (#383). Fully recorded (either rail): hold/code is
 * reconciliation-only; partial: not usable until support
 * confirms; no refund keeps prior wording, no bank promise.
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

describe("#403 partial/schedule/price email warns not to fly on recorded refund", () => {
  it.each([
    ["agency", agencyFull],
    ["gateway", gatewayFull],
  ] as const)("fully refunded (%s): reconciliation-only warning on every kind",
    (_rail, payload) => {
      for (const kind of kinds) {
        const { body } = renderNotification(kind, payload, brand);
        expect(body).toContain("không dựa vào chỗ/mã đặt chỗ");
        expect(body).toContain("mã chỉ để đối chiếu");
        expect(body).toContain("đặt lại chuyến mới");
      }
    });

  it.each([
    ["agency", agencyPartial],
    ["gateway", gatewayPartial],
  ] as const)("partial refund (%s): not usable until support confirms",
    (_rail, payload) => {
      for (const kind of kinds) {
        const { body } = renderNotification(kind, payload, brand);
        expect(body).toContain("chưa dựa vào đơn này để làm thủ tục bay");
        expect(body).toContain("bộ phận hỗ trợ xác nhận");
        expect(body).not.toContain("đặt lại chuyến mới");
      }
    });

  it("gateway rail never claims the agency holds the money", () => {
    for (const kind of kinds) {
      const { body } = renderNotification(kind, gatewayPartial, brand);
      expect(body).toContain("qua cổng thanh toán");
      expect(body).not.toContain("hoàn thủ công qua agency");
    }
  });

  it("no refund recorded: no warning, prior wording unchanged", () => {
    for (const kind of kinds) {
      const { body } = renderNotification(
        kind, { ...base, providerPaid: true }, brand);
      expect(body).not.toContain("dựa vào chỗ/mã đặt chỗ");
      expect(body).not.toContain("chưa dựa vào đơn này");
      expect(body).not.toContain("ghi nhận hoàn");
    }
  });
});
