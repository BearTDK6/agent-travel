import { describe, expect, it } from "vitest";
import { renderNotification } from "../src/notify.js";

/**
 * #447 (#171): an AWAITING_PAYMENT_QR email queued before a
 * recorded refund stopped urging the QR scan (#399) but never
 * warned not to fly on the order/code, unlike ORDER_HELD (#401),
 * ORDER_PARTIAL/SCHEDULE_CHANGED/PRICE_MISMATCH (#403),
 * HOLD_EXPIRY_REMINDER (#407) and TICKET_ISSUED (#405). A QR order
 * paid then refunded may already carry an airline booking code.
 * Fully recorded (either rail): code is reconciliation-only and a
 * new trip may be booked; partial: not usable / not rebookable
 * until support confirms; no refund keeps the QR wording, and the
 * gateway rail never claims the agency holds the money.
 */

const brand = { brandName: "Muse Travel", supportChannelLabel: "Hỗ trợ Muse" };
const base = {
  maskedOrderCode: "OTA•••56",
  route: "HAN → SGN",
  departureAt: "2026-12-22T08:00:00+07:00",
  totalPriceVnd: 970_181,
  holdUntil: "2026-12-20T08:00:00+07:00",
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

describe("#447 AWAITING_PAYMENT_QR warns not to fly on recorded refund", () => {
  it.each([
    ["agency", agencyFull],
    ["gateway", gatewayFull],
  ] as const)("fully refunded (%s): code is reconciliation-only",
    (_rail, payload) => {
      const { subject, body } = renderNotification(
        "AWAITING_PAYMENT_QR", payload, brand);
      expect(subject).toContain("hoàn");
      expect(body).toContain(
        "không dựa vào chỗ/mã đặt chỗ của đơn này để làm thủ tục bay");
      expect(body).toContain("mã chỉ để đối chiếu");
      expect(body).toContain("đặt lại chuyến mới");
      expect(body).not.toContain("quét mã QR");
      expect(body).not.toContain("Nếu cần hủy/hoàn");
    });

  it.each([
    ["agency", agencyPartial],
    ["gateway", gatewayPartial],
  ] as const)("partial refund (%s): not flyable until support confirms",
    (_rail, payload) => {
      const { body } = renderNotification(
        "AWAITING_PAYMENT_QR", payload, brand);
      expect(body).toContain(
        "chưa dựa vào đơn này để làm thủ tục bay cho tới khi bộ phận hỗ trợ xác nhận");
      expect(body).toContain("KHÔNG thanh toán lại");
      expect(body).toContain("chưa đặt lại");
      expect(body).not.toContain("đặt lại chuyến mới");
      expect(body).not.toContain("quét mã QR");
    });

  it("gateway refund never claims the agency rail", () => {
    for (const payload of [gatewayFull, gatewayPartial]) {
      const { subject, body } = renderNotification(
        "AWAITING_PAYMENT_QR", payload, brand);
      expect(subject).not.toContain("agency");
      expect(body).toContain("qua cổng thanh toán");
      expect(body).not.toContain("hoàn thủ công qua agency");
    }
  });

  it("no refund keeps the QR payment wording", () => {
    const { subject, body } = renderNotification(
      "AWAITING_PAYMENT_QR", base, brand);
    expect(subject).toContain("đang chờ thanh toán QR");
    expect(body).toContain("quét mã QR");
    expect(body).not.toContain("để làm thủ tục bay");
  });
});
