import { describe, expect, it } from "vitest";
import { renderNotification } from "../src/notify.js";

/**
 * #429 (#171): the partial recorded-refund email line (agency
 * #361, gateway #383) only forbade paying again — unlike the web
 * and itinerary surfaces (#417/#419/#421/#427) it never told the
 * traveller not to rebook while the remainder is still being
 * processed. Partial (either rail) now keeps that guard; fully
 * recorded still invites a new trip; no refund is unchanged, and
 * the gateway rail never claims the agency holds the money.
 */

const brand = { brandName: "Muse Travel", supportChannelLabel: "Hỗ trợ Muse" };
const base = {
  maskedOrderCode: "OTA•••56",
  route: "HAN → SGN",
  departureAt: "2026-12-22T08:00:00+07:00",
  totalPriceVnd: 970_181,
  holdUntil: null,
};
const link = {
  link: "https://example.invalid/itinerary/token",
  expiresAt: "2026-12-23T08:00:00+07:00",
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
const GUARD =
  "KHÔNG thanh toán lại cho đơn này và chưa đặt lại cho tới khi " +
  "bộ phận hỗ trợ xác nhận";

describe("#429 partial-refund email keeps do-not-rebook guard", () => {
  it.each([
    ["agency", agencyPartial],
    ["gateway", gatewayPartial],
  ] as const)("partial refund (%s): guard on held/rejected/ticket mail",
    (_rail, payload) => {
      for (const kind of ["PROVIDER_PAID_HELD", "ORDER_REJECTED"] as const) {
        const { body } = renderNotification(kind, payload, brand);
        expect(body).toContain(GUARD);
        expect(body).not.toContain("đặt lại chuyến mới");
      }
      const { body } = renderNotification(
        "TICKET_ISSUED", payload, brand, link);
      expect(body).toContain(GUARD);
      expect(body).not.toContain("đặt lại chuyến mới");
    });

  it.each([
    ["agency", agencyFull],
    ["gateway", gatewayFull],
  ] as const)("fully refunded (%s): rebook invited, no guard",
    (_rail, payload) => {
      const { body } = renderNotification(
        "PROVIDER_PAID_HELD", payload, brand);
      expect(body).toContain("đặt lại chuyến mới");
      expect(body).not.toContain("chưa đặt lại");
    });

  it("gateway partial never claims the agency holds the money", () => {
    const { body } = renderNotification(
      "PROVIDER_PAID_HELD", gatewayPartial, brand);
    expect(body).toContain("qua cổng thanh toán");
    expect(body).not.toContain("hoàn thủ công qua agency");
  });

  it("no refund recorded: prior wording, no guard added", () => {
    const { body } = renderNotification(
      "PROVIDER_PAID_HELD", { ...base, providerPaid: true }, brand);
    expect(body).not.toContain("chưa đặt lại");
    expect(body).not.toContain("ghi nhận hoàn");
  });
});
