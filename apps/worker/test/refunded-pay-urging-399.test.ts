import { describe, expect, it } from "vitest";
import { renderNotification } from "../src/notify.js";

/**
 * #399 (#171): ORDER_HELD / AWAITING_PAYMENT_QR / HOLD_EXPIRY_REMINDER
 * emails queued before a refund was recorded still urged payment
 * ("thanh toán trước …", QR scan instructions, "Thanh toán ngay")
 * even though the claim-merged payload already carried the recorded
 * refund (#361/#379/#383 fixed the other kinds). A recorded refund
 * (either rail) drops every pay-urging line; fully recorded allows a
 * new trip, partial keeps the manual follow-up, no refund is
 * unchanged, and recorded is never promised as banked.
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
const kinds = ["ORDER_HELD", "AWAITING_PAYMENT_QR", "HOLD_EXPIRY_REMINDER"] as const;
const payUrging = [
  "thanh toán trước", "thanh toán sớm", "Thanh toán ngay",
  "quét mã QR", "chuyển khoản", "đang chờ thanh toán QR",
  "Sắp hết hạn giữ chỗ", "Đã giữ chỗ đơn",
];

describe("#399 pay-urging emails follow recorded refund", () => {
  it.each([
    ["agency", agencyFull, "hoàn thủ công qua agency"],
    ["gateway", gatewayFull, "qua cổng thanh toán đã được ghi nhận hoàn"],
  ] as const)("fully refunded (%s): no pay-urging, may rebook",
    (_rail, payload, refundWording) => {
      for (const kind of kinds) {
        const { subject, body } = renderNotification(kind, payload, brand);
        expect(subject).toContain("hoàn");
        expect(subject).toContain("đủ");
        expect(body).toContain(refundWording);
        expect(body).toContain("đặt lại chuyến mới");
        for (const line of payUrging) {
          expect(body, `${kind}: ${line}`).not.toContain(line);
          expect(subject, `${kind}: ${line}`).not.toContain(line);
        }
        expect(body).not.toContain("Nếu cần hủy/hoàn");
      }
    });

  it.each([
    ["agency", agencyPartial],
    ["gateway", gatewayPartial],
  ] as const)("partial refund (%s): no pay-urging, no rebook yet",
    (_rail, payload) => {
      for (const kind of kinds) {
        const { subject, body } = renderNotification(kind, payload, brand);
        expect(subject).toContain("một phần");
        expect(body).toContain("KHÔNG thanh toán lại");
        expect(body).not.toContain("đặt lại chuyến mới");
        for (const line of payUrging) {
          expect(body, `${kind}: ${line}`).not.toContain(line);
          expect(subject, `${kind}: ${line}`).not.toContain(line);
        }
      }
    });

  it("gateway refund never claims the agency rail", () => {
    for (const kind of kinds) {
      const { subject, body } = renderNotification(kind, gatewayFull, brand);
      expect(subject).not.toContain("agency");
      expect(body).not.toContain("qua agency");
    }
  });

  it("no refund recorded: pay-urging wording unchanged", () => {
    const held = renderNotification("ORDER_HELD", base, brand);
    expect(held.subject).toContain("Đã giữ chỗ");
    expect(held.body).toContain("thanh toán trước");
    const qr = renderNotification("AWAITING_PAYMENT_QR", base, brand);
    expect(qr.subject).toContain("đang chờ thanh toán QR");
    expect(qr.body).toContain("quét mã QR");
    const reminder = renderNotification("HOLD_EXPIRY_REMINDER", base, brand);
    expect(reminder.subject).toContain("Sắp hết hạn giữ chỗ");
    expect(reminder.body).toContain("Thanh toán ngay");
  });
});
