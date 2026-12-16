import { describe, expect, it } from "vitest";
import { renderNotification } from "../src/notify.js";

/**
 * #449 (#171): ORDER_REJECTED / ORDER_EXPIRED emails queued before
 * a recorded refund followed the refund in subject/body (#361/
 * #383/#393) and kept the partial do-not-rebook guard (#429), but
 * never warned not to fly on the order/codes, unlike ORDER_HELD
 * (#401), ORDER_PARTIAL/SCHEDULE_CHANGED/PRICE_MISMATCH (#403),
 * HOLD_EXPIRY_REMINDER (#407), TICKET_ISSUED (#405) and
 * AWAITING_PAYMENT_QR (#447). An expired order once carried a hold
 * code/PNR from an earlier email; a rejected paid order may carry
 * an airline-side code. Fully recorded (either rail): code is
 * reconciliation-only and a new trip may be booked; partial: not
 * usable / not rebookable until support confirms; no refund keeps
 * the prior wording, and the gateway rail never claims agency.
 */

const brand = { brandName: "Muse Travel", supportChannelLabel: "Hỗ trợ Muse" };
const base = {
  maskedOrderCode: "OTA•••56",
  route: "HAN → SGN",
  departureAt: "2026-12-22T08:00:00+07:00",
  totalPriceVnd: 970_181,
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
const kinds = ["ORDER_REJECTED", "ORDER_EXPIRED"] as const;

describe("#449 rejected/expired emails warn not to fly on recorded refund", () => {
  it.each(kinds)("%s fully refunded (both rails): code is reconciliation-only",
    (kind) => {
      for (const payload of [agencyFull, gatewayFull]) {
        const { subject, body } = renderNotification(kind, payload, brand);
        expect(subject).toContain("hoàn");
        expect(body).toContain(
          "không dựa vào chỗ/mã đặt chỗ của đơn này để làm thủ tục bay");
        expect(body).toContain("mã chỉ để đối chiếu");
        expect(body).toContain("đặt lại chuyến mới");
        expect(body).not.toContain("Nếu cần hủy/hoàn");
      }
    });

  it.each(kinds)("%s partial refund (both rails): not flyable until support confirms",
    (kind) => {
      for (const payload of [agencyPartial, gatewayPartial]) {
        const { body } = renderNotification(kind, payload, brand);
        expect(body).toContain(
          "chưa dựa vào đơn này để làm thủ tục bay cho tới khi bộ phận hỗ trợ xác nhận");
        expect(body).toContain("KHÔNG thanh toán lại");
        expect(body).toContain("chưa đặt lại");
        expect(body).not.toContain("đặt lại chuyến mới");
      }
    });

  it("gateway refund never claims the agency rail", () => {
    for (const kind of kinds) {
      for (const payload of [gatewayFull, gatewayPartial]) {
        const { subject, body } = renderNotification(kind, payload, brand);
        expect(subject).not.toContain("agency");
        expect(body).toContain("qua cổng thanh toán");
        expect(body).not.toContain("hoàn thủ công qua agency");
      }
    }
  });

  it("no refund keeps the prior rejected/expired wording", () => {
    const rejected = renderNotification("ORDER_REJECTED", base, brand);
    expect(rejected.subject).toContain("Chưa giữ được chỗ");
    expect(rejected.body).toContain("chưa bị thu tiền");
    expect(rejected.body).not.toContain("để làm thủ tục bay");
    const expired = renderNotification("ORDER_EXPIRED", base, brand);
    expect(expired.subject).toContain("đã hết hạn giữ chỗ");
    expect(expired.body).toContain("đặt lại chuyến mới");
    expect(expired.body).not.toContain("để làm thủ tục bay");
  });
});
