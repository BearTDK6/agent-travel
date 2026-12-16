import { describe, expect, it } from "vitest";
import { renderNotification } from "../src/notify.js";

/**
 * #457 (#171): ORDER_HELD / AWAITING_PAYMENT_QR /
 * HOLD_EXPIRY_REMINDER emails queued before a recorded refund
 * carry the refund subject (#379), drop the pay-urging (#399)
 * and warn not to fly on the order/code (#401/#407/#447), but
 * the opening still only read "no longer needs payment to hold"
 * / "no longer awaiting QR payment" without naming the refund —
 * the same gap #451/#453/#455 fixed for the other kinds. With a
 * recorded refund (either rail, partial or full) the opening
 * names it; no refund keeps the prior wording; the gateway rail
 * never claims the agency holds the money.
 */

const brand = { brandName: "Muse Travel", supportChannelLabel: "Hỗ trợ Muse" };
const base = {
  maskedOrderCode: "OTA•••57",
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
const kinds = [
  "ORDER_HELD", "AWAITING_PAYMENT_QR", "HOLD_EXPIRY_REMINDER",
] as const;

describe("#457 held/QR/reminder opening follows recorded refund", () => {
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
        expect(body).not.toContain("Thanh toán ngay");
        expect(body).not.toContain("quét mã QR");
      }
    });

  it.each([
    ["agency", agencyPartial],
    ["gateway", gatewayPartial],
  ] as const)("partial (%s): guard kept, no new-trip invite",
    (_rail, payload) => {
      for (const kind of kinds) {
        const { body } = renderNotification(kind, payload, brand);
        expect(body).toContain("chưa dựa vào");
        expect(body).toContain("KHÔNG thanh toán lại");
        expect(body).not.toContain("đặt lại chuyến mới");
      }
    });

  it.each([
    ["agency", agencyFull],
    ["gateway", gatewayFull],
  ] as const)("full (%s): reference-only, new trip allowed",
    (_rail, payload) => {
      for (const kind of kinds) {
        const { body } = renderNotification(kind, payload, brand);
        expect(body).toContain("chỉ để đối chiếu");
        expect(body).toContain("đặt lại chuyến mới");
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
    const held = renderNotification("ORDER_HELD", base, brand).body;
    expect(held.split("\n")[0]).toContain("đã được giữ chỗ");
    const qr = renderNotification(
      "AWAITING_PAYMENT_QR", base, brand).body;
    expect(qr.split("\n")[0]).toContain("đang chờ thanh toán qua mã QR");
    const reminder = renderNotification(
      "HOLD_EXPIRY_REMINDER", base, brand).body;
    expect(reminder.split("\n")[0]).toContain("sắp hết hạn giữ chỗ");
    for (const body of [held, qr, reminder]) {
      expect(body).not.toContain("khoản hoàn được ghi nhận");
    }
  });
});
