import { describe, expect, it } from "vitest";
import { renderNotification } from "../src/notify.js";

/**
 * #401 (#171): hold-asserting emails (ORDER_HELD / PROVIDER_PAID_HELD
 * / PROVIDER_PAID_NOT_HELD) queued before a refund was recorded still
 * opened with a still-usable paid hold ("đã giữ chỗ", OTP booking-code
 * lookup) even though subject/refund line already followed the
 * recorded refund (#361/#379/#383/#399). Fully recorded must warn
 * not to fly on the hold/code (reconciliation only, mirrors web
 * #385/#389); partial keeps the guard; no refund is unchanged.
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
const kinds = ["ORDER_HELD", "PROVIDER_PAID_HELD", "PROVIDER_PAID_NOT_HELD"] as const;

describe("#401 hold-asserting emails follow recorded refund", () => {
  it.each([
    ["agency", agencyFull, "hoàn thủ công qua agency"],
    ["gateway", gatewayFull, "qua cổng thanh toán đã được ghi nhận hoàn"],
  ] as const)("fully refunded (%s): no usable-hold claim, may rebook",
    (_rail, payload, refundWording) => {
      for (const kind of kinds) {
        const { subject, body } = renderNotification(kind, payload, brand);
        expect(subject, kind).toContain("hoàn");
        expect(body, kind).toContain(refundWording);
        expect(body, kind).toContain("đặt lại chuyến mới");
        expect(body, kind).toContain(
          "không dựa vào chỗ/mã đặt chỗ của đơn này để làm thủ tục bay");
        expect(body, kind).toContain("mã chỉ để đối chiếu");
        expect(body, kind).not.toContain("đã được giữ chỗ");
        expect(body, kind).not.toContain("và đã giữ chỗ");
        expect(body, kind).not.toContain("Mã đặt chỗ đầy đủ chỉ hiển thị");
        expect(body, kind).not.toContain("Nếu cần hủy/hoàn");
      }
    });

  it.each([
    ["agency", agencyPartial],
    ["gateway", gatewayPartial],
  ] as const)("partial refund (%s): guard kept, no rebook yet",
    (_rail, payload) => {
      for (const kind of kinds) {
        const { subject, body } = renderNotification(kind, payload, brand);
        expect(subject, kind).toContain("một phần");
        expect(body, kind).toContain("KHÔNG thanh toán lại");
        expect(body, kind).toContain(
          "chưa dựa vào đơn này để làm thủ tục bay");
        expect(body, kind).not.toContain("đặt lại chuyến mới");
        expect(body, kind).not.toContain("đã được giữ chỗ");
        expect(body, kind).not.toContain("và đã giữ chỗ");
      }
    });

  it("gateway refund never claims the agency rail", () => {
    for (const payload of [gatewayFull, gatewayPartial]) {
      for (const kind of kinds) {
        const { subject, body } = renderNotification(kind, payload, brand);
        expect(subject, kind).not.toContain("agency");
        expect(body, kind).not.toContain("qua agency");
        expect(body, kind).not.toContain("hãng/agency");
      }
    }
  });

  it("no refund recorded: hold wording unchanged", () => {
    const held = renderNotification("ORDER_HELD", base, brand);
    expect(held.body).toContain("đã được giữ chỗ");
    expect(held.body).toContain("thanh toán trước");
    const paidHeld = renderNotification(
      "PROVIDER_PAID_HELD", { ...base, providerPaid: true }, brand);
    expect(paidHeld.body).toContain("và đã giữ chỗ");
    expect(paidHeld.body).toContain("Mã đặt chỗ đầy đủ chỉ hiển thị");
    expect(paidHeld.body).not.toContain("không dựa vào chỗ");
    const notHeld = renderNotification(
      "PROVIDER_PAID_NOT_HELD", { ...base, providerPaid: true }, brand);
    expect(notHeld.body).toContain("chưa xác nhận giữ chỗ/mã đặt chỗ");
    expect(notHeld.body).not.toContain("chưa dựa vào đơn này");
  });
});
