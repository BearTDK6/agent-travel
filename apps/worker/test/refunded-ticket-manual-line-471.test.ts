import { describe, expect, it } from "vitest";
import { renderNotification } from "../src/notify.js";

/**
 * #471 (#171): #469 gave every other worker email a manual line
 * naming the remaining refund on a partial recorded refund, but
 * TICKET_ISSUED (excluded from that slice) only carried the refund
 * line + do-not-fly guard (#405) — the remaining refund's manual
 * handling was never named. Partial (either rail): reuse the #469
 * manual line. Full: no manual line. No refund: prior wording.
 */

const brand = { brandName: "Muse Travel", supportChannelLabel: "Hỗ trợ Muse" };
const base = {
  maskedOrderCode: "OTA•••71",
  route: "HAN → SGN",
  departureAt: "2026-12-22T08:00:00+07:00",
  totalPriceVnd: 970_181,
  holdUntil: null,
  documentsMasked: ["***1234"],
};
const link = {
  link: "https://example.invalid/itinerary/token",
  expiresAt: "2026-12-23T08:00:00+07:00",
};
const agencyPartial = {
  ...base, providerPaid: true,
  agencyRefundedTotalVnd: 400_000, agencyRefundFullyRecorded: false,
};
const agencyFull = {
  ...base, providerPaid: true,
  agencyRefundedTotalVnd: 970_181, agencyRefundFullyRecorded: true,
};
const gatewayPartial = {
  ...base, recordedPayment: true,
  gatewayRefundedTotalVnd: 400_000, gatewayRefundFullyRecorded: false,
};
const gatewayFull = {
  ...base, recordedPayment: true,
  gatewayRefundedTotalVnd: 970_181, gatewayRefundFullyRecorded: true,
};

describe("#471 TICKET_ISSUED partial-refund manual line", () => {
  it("partial agency: remaining refund via agency, no fresh invite", () => {
    const { body } = renderNotification(
      "TICKET_ISSUED", agencyPartial, brand, link);
    expect(body).toContain(
      "Phần hoàn còn lại được xử lý thủ công qua agency");
    expect(body).not.toContain("Nếu cần hủy/hoàn");
    expect(body).toContain("KHÔNG thanh toán lại");
    expect(body).toContain("chưa đặt lại");
    expect(body).not.toContain("đặt lại chuyến mới");
    expect(body).toContain("chưa dựa vào vé/hành trình này để bay");
  });

  it("partial gateway: remaining refund manual, never agency-held", () => {
    const { body } = renderNotification(
      "TICKET_ISSUED", gatewayPartial, brand, link);
    expect(body).toContain(
      "Phần hoàn còn lại được bộ phận hỗ trợ xử lý thủ công");
    expect(body).not.toContain("Nếu cần hủy/hoàn");
    expect(body).not.toContain("thủ công qua agency");
    expect(body).toContain("KHÔNG thanh toán lại");
    expect(body).toContain("chưa đặt lại");
    expect(body).not.toContain("đặt lại chuyến mới");
  });

  it.each([
    ["agency", agencyFull],
    ["gateway", gatewayFull],
  ] as const)("full (%s): no manual line, new trip allowed",
    (_rail, payload) => {
      const { body } = renderNotification(
        "TICKET_ISSUED", payload, brand, link);
      expect(body).not.toContain("Phần hoàn còn lại được");
      expect(body).not.toContain("Nếu cần hủy/hoàn");
      expect(body).toContain("đặt lại chuyến mới");
      expect(body).toContain("không dựa vào vé/hành trình này để bay");
    });

  it("no refund recorded: prior wording unchanged", () => {
    const { body } = renderNotification(
      "TICKET_ISSUED", { ...base, providerPaid: true }, brand, link);
    expect(body).toContain("Nếu cần hủy/hoàn");
    expect(body).not.toContain("Phần hoàn còn lại được");
  });
});
