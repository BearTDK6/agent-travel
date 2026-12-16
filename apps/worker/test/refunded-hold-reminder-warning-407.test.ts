import { describe, expect, it } from "vitest";
import { renderNotification } from "../src/notify.js";

/**
 * #407 (#171): a HOLD_EXPIRY_REMINDER email queued before a
 * recorded refund stopped urging payment (#399) but never warned
 * not to fly on the reminded hold/code, unlike ORDER_HELD
 * (#401) and ORDER_PARTIAL/SCHEDULE_CHANGED/PRICE_MISMATCH
 * (#403). Fully recorded (either rail): the hold/code is
 * reconciliation-only and a new trip may be booked; partial:
 * not usable until support confirms; no refund keeps the prior
 * reminder wording, and the gateway rail never claims the
 * agency holds the money.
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

describe("#407 HOLD_EXPIRY_REMINDER warns not to fly on recorded refund", () => {
  it.each([
    ["agency", agencyFull],
    ["gateway", gatewayFull],
  ] as const)("fully refunded (%s): hold/code is reconciliation-only",
    (_rail, payload) => {
      const { subject, body } = renderNotification(
        "HOLD_EXPIRY_REMINDER", payload, brand);
      expect(subject).toContain("hoàn");
      expect(body).toContain(
        "không dựa vào chỗ/mã đặt chỗ của đơn này để làm thủ tục bay");
      expect(body).toContain("mã chỉ để đối chiếu");
      expect(body).toContain("đặt lại chuyến mới");
      expect(body).not.toContain("Thanh toán ngay");
      expect(body).not.toContain("Nếu cần hủy/hoàn");
    });

  it.each([
    ["agency", agencyPartial],
    ["gateway", gatewayPartial],
  ] as const)("partial refund (%s): not flyable until support confirms",
    (_rail, payload) => {
      const { body } = renderNotification(
        "HOLD_EXPIRY_REMINDER", payload, brand);
      expect(body).toContain(
        "chưa dựa vào đơn này để làm thủ tục bay cho tới khi bộ phận hỗ trợ xác nhận");
      expect(body).toContain("KHÔNG thanh toán lại");
      expect(body).not.toContain("đặt lại chuyến mới");
      expect(body).not.toContain("Thanh toán ngay");
    });

  it("gateway refund never claims the agency rail", () => {
    for (const payload of [gatewayFull, gatewayPartial]) {
      const { subject, body } = renderNotification(
        "HOLD_EXPIRY_REMINDER", payload, brand);
      expect(subject).not.toContain("agency");
      expect(body).toContain("qua cổng thanh toán");
      expect(body).not.toContain("hoàn thủ công qua agency");
    }
  });

  it("no refund recorded: reminder wording unchanged, no warning", () => {
    const { subject, body } = renderNotification(
      "HOLD_EXPIRY_REMINDER", base, brand);
    expect(subject).toContain("Sắp hết hạn giữ chỗ");
    expect(body).toContain("Thanh toán ngay để giữ chỗ");
    expect(body).not.toContain("dựa vào chỗ/mã đặt chỗ");
    expect(body).not.toContain("ghi nhận hoàn");
  });
});
