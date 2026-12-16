import { describe, expect, it } from "vitest";
import { renderNotification } from "../src/notify.js";

/**
 * #461 (#171): ORDER_HELD / AWAITING_PAYMENT_QR emails queued
 * before a recorded refund drop the OTP lookup line entirely
 * (#399), while PROVIDER_PAID_* partial refunds keep it
 * reference-only for the refund status (#459). Partial: lookup
 * is reference-only, never an invitation to fetch the booking
 * code or scan the QR. Full: no lookup invite. No refund:
 * prior wording unchanged.
 */

const brand = { brandName: "Muse Travel", supportChannelLabel: "Hỗ trợ Muse" };
const base = {
  maskedOrderCode: "OTA•••61",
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
const kinds = ["ORDER_HELD", "AWAITING_PAYMENT_QR"] as const;

describe("#461 held/QR OTP lookup line follows recorded refund", () => {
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
        expect(body, kind).not.toContain("Mã đặt chỗ đầy đủ chỉ hiển thị");
        expect(body, kind).not.toContain("để xem mã QR");
        expect(body, kind).not.toContain("quét mã QR");
        expect(body, kind).toContain("KHÔNG thanh toán lại");
        expect(body, kind).toContain("chưa đặt lại");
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
    const held = renderNotification("ORDER_HELD", base, brand).body;
    expect(held).toContain("Mã đặt chỗ đầy đủ chỉ hiển thị");
    const qr = renderNotification("AWAITING_PAYMENT_QR", base, brand).body;
    expect(qr).toContain("Tra cứu đơn và xác thực OTP để xem mã QR");
    for (const body of [held, qr]) {
      expect(body).not.toContain("chỉ để đối chiếu trạng thái hoàn");
      expect(body).not.toContain("khoản hoàn được ghi nhận");
    }
  });
});
