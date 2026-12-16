import { describe, expect, it } from "vitest";
import { renderNotification } from "../src/notify.js";

/**
 * #383 (#171): a recorded gateway refund (`payment_refunds`,
 * OTA-055) must outrank the recorded-payment email variants the
 * same way a recorded agency refund does (#361/#379) — an email
 * queued before the refund was recorded and sent after it must
 * not invite a cancel/refund that already happened, nor forbid
 * rebooking once the refund is fully recorded. Wording stays on
 * the gateway/bank rail: never claim the agency holds the money,
 * and recorded is not proof the money reached the bank.
 */

const brand = { brandName: "Muse Travel", supportChannelLabel: "Hỗ trợ Muse" };
const payload = {
  maskedOrderCode: "OTA•••56",
  route: "HAN → SGN",
  departureAt: "2026-12-22T08:00:00+07:00",
  totalPriceVnd: 970_181,
  holdUntil: null,
  recordedPayment: true,
};
const full = {
  ...payload,
  gatewayRefundedTotalVnd: 970_181,
  gatewayRefundFullyRecorded: true,
};
const partial = {
  ...payload,
  gatewayRefundedTotalVnd: 400_000,
  gatewayRefundFullyRecorded: false,
};

describe("renderNotification gateway refund recorded (#383)", () => {
  it.each([
    "ORDER_REJECTED",
    "ORDER_PARTIAL",
    "SCHEDULE_CHANGED",
    "PRICE_MISMATCH",
    "ORDER_EXPIRED",
  ] as const)("%s: fully refunded reads recorded, rebook allowed", (kind) => {
    const { subject, body } = renderNotification(kind, full, brand);
    expect(body).toContain("qua cổng thanh toán đã được ghi nhận hoàn");
    expect(body).toContain("đặt lại chuyến mới");
    expect(body).not.toContain("không đặt lại");
    expect(body).not.toContain("Nếu cần hủy/hoàn");
    expect(body).not.toContain("agency");
    expect(subject).toContain("Đã ghi nhận hoàn tiền đủ đơn");
  });

  it.each([
    "ORDER_REJECTED",
    "ORDER_EXPIRED",
  ] as const)("%s: partial refund names amount, support keeps remainder", (kind) => {
    const { subject, body } = renderNotification(kind, partial, brand);
    expect(body).toContain("Một phần tiền đã thanh toán qua cổng thanh toán");
    expect(body).toContain("400.000");
    expect(body).toContain("KHÔNG thanh toán lại");
    expect(body).not.toContain("đặt lại chuyến mới");
    expect(body).not.toContain("agency");
    expect(subject).toContain("Đã ghi nhận hoàn tiền một phần đơn");
  });

  it("TICKET_ISSUED fully refunded warns not to fly on the itinerary", () => {
    const { subject, body } = renderNotification("TICKET_ISSUED", full, brand, {
      link: "https://example.com/i/token",
      expiresAt: "2026-12-23T01:00:00.000Z",
    });
    expect(body).toContain("qua cổng thanh toán đã được ghi nhận hoàn");
    expect(body).toContain("không dựa vào vé/hành trình này để bay");
    expect(body).not.toContain("agency");
    expect(subject).toContain("Đã ghi nhận hoàn tiền đủ đơn");
    expect(subject).not.toContain("Vé điện tử");
  });

  it("TICKET_ISSUED partial refund keeps remainder with support", () => {
    const { body } = renderNotification("TICKET_ISSUED", partial, brand, {
      link: "https://example.com/i/token",
      expiresAt: "2026-12-23T01:00:00.000Z",
    });
    expect(body).toContain("Một phần tiền đã thanh toán qua cổng thanh toán");
    expect(body).not.toContain("không dựa vào vé/hành trình này để bay");
  });

  it("no refund recorded: recorded-payment wording unchanged", () => {
    const { subject, body } = renderNotification("ORDER_EXPIRED", payload, brand);
    expect(body).toContain("đã được ghi nhận thanh toán");
    expect(body).toContain("không đặt lại");
    expect(body).not.toContain("ghi nhận hoàn");
    expect(subject).not.toContain("hoàn tiền");
  });

  it("agency money alone never gets gateway refund wording", () => {
    const { body } = renderNotification("ORDER_EXPIRED", {
      ...payload,
      recordedPayment: false,
      providerPaid: true,
      gatewayRefundedTotalVnd: 970_181,
      gatewayRefundFullyRecorded: true,
    }, brand);
    expect(body).not.toContain("qua cổng thanh toán đã được ghi nhận hoàn");
    expect(body).toContain("qua kênh của hãng/agency");
  });

  it("agency refund wording still wins its own rail", () => {
    const { subject, body } = renderNotification("ORDER_EXPIRED", {
      ...payload,
      recordedPayment: false,
      providerPaid: true,
      agencyRefundedTotalVnd: 970_181,
      agencyRefundFullyRecorded: true,
    }, brand);
    expect(body).toContain("hoàn thủ công qua agency");
    expect(subject).toContain("Agency đã ghi nhận hoàn thủ công đủ đơn");
  });
});
