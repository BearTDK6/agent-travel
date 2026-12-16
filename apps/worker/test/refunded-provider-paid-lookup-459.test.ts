import { describe, expect, it } from "vitest";
import { renderNotification } from "../src/notify.js";

/**
 * #459 (#171): PROVIDER_PAID_HELD / PROVIDER_PAID_NOT_HELD emails
 * queued before a recorded refund already carry the refund
 * subject (#379) and the opening/guard (#401), but the OTP
 * lookup line still invited fetching the full booking code
 * (partial, HELD) or checking the latest status (full,
 * NOT_HELD — HELD already dropped it when fully refunded).
 * Partial: lookup is reference-only for the refund status.
 * Full: no lookup invite at all. No refund: prior wording.
 */

const brand = { brandName: "Muse Travel", supportChannelLabel: "Hỗ trợ Muse" };
const base = {
  maskedOrderCode: "OTA•••59",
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
const kinds = ["PROVIDER_PAID_HELD", "PROVIDER_PAID_NOT_HELD"] as const;

describe("#459 provider-paid OTP lookup line follows recorded refund", () => {
  it.each([
    ["agency", agencyPartial],
    ["gateway", gatewayPartial],
  ] as const)("partial (%s): lookup reference-only, guard kept",
    (_rail, payload) => {
      for (const kind of kinds) {
        const { body } = renderNotification(kind, payload, brand);
        expect(body, kind).not.toContain("Mã đặt chỗ đầy đủ chỉ hiển thị");
        expect(body, kind).toContain(
          "tra cứu đơn và xác thực OTP chỉ để đối chiếu trạng thái hoàn");
        expect(body, kind).toContain("chưa dựa vào đơn này để làm thủ tục bay");
        expect(body, kind).toContain("KHÔNG thanh toán lại");
        expect(body, kind).not.toContain("đặt lại chuyến mới");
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
        expect(body, kind).toContain("mã chỉ để đối chiếu");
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

  it("no refund recorded: prior lookup wording unchanged", () => {
    const held = renderNotification(
      "PROVIDER_PAID_HELD", { ...base, providerPaid: true }, brand).body;
    expect(held).toContain("Mã đặt chỗ đầy đủ chỉ hiển thị");
    const notHeld = renderNotification(
      "PROVIDER_PAID_NOT_HELD", { ...base, providerPaid: true }, brand).body;
    expect(notHeld).toContain(
      "Tra cứu đơn và xác thực OTP để xem trạng thái mới nhất của đơn.");
    for (const body of [held, notHeld]) {
      expect(body).not.toContain("chỉ để đối chiếu trạng thái hoàn");
      expect(body).not.toContain("khoản hoàn được ghi nhận");
    }
  });
});
