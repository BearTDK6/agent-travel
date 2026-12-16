import { describe, expect, it } from "vitest";
import { renderNotification } from "../src/notify.js";

/**
 * #405 (#171): a TICKET_ISSUED email queued before a partial
 * recorded refund still presented the ticket/documents/itinerary
 * link as flyable — only a fully recorded refund warned not to
 * fly on it (#361/#383). Partial (either rail): not usable until
 * support confirms, mirroring refundHoldWarning (#401/#403);
 * fully keeps its warning; no refund keeps prior wording, and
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

describe("#405 TICKET_ISSUED email warns not to fly on recorded refund", () => {
  it.each([
    ["agency", agencyPartial],
    ["gateway", gatewayPartial],
  ] as const)("partial refund (%s): not flyable until support confirms",
    (_rail, payload) => {
      const { body } = renderNotification("TICKET_ISSUED", payload, brand, link);
      expect(body).toContain(
        "chưa dựa vào vé/hành trình này để bay cho tới khi bộ phận hỗ trợ xác nhận");
      expect(body).toContain("KHÔNG thanh toán lại");
      expect(body).not.toContain("đặt lại chuyến mới");
    });

  it.each([
    ["agency", agencyFull],
    ["gateway", gatewayFull],
  ] as const)("fully refunded (%s): keep do-not-fly warning + rebook",
    (_rail, payload) => {
      const { body } = renderNotification("TICKET_ISSUED", payload, brand, link);
      expect(body).toContain("không dựa vào vé/hành trình này để bay");
      expect(body).not.toContain("chưa dựa vào vé/hành trình");
      expect(body).toContain("đặt lại chuyến mới");
    });

  it("gateway partial never claims the agency holds the money", () => {
    const { body } = renderNotification(
      "TICKET_ISSUED", gatewayPartial, brand, link);
    expect(body).toContain("qua cổng thanh toán");
    expect(body).not.toContain("hoàn thủ công qua agency");
  });

  it("no refund recorded: no warning, prior wording unchanged", () => {
    const { body } = renderNotification(
      "TICKET_ISSUED", { ...base, providerPaid: true }, brand, link);
    expect(body).not.toContain("dựa vào vé/hành trình");
    expect(body).not.toContain("ghi nhận hoàn");
    expect(body).toContain("đang do hãng/agency giữ");
  });
});
