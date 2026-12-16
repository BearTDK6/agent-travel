import { describe, expect, it } from "vitest";
import { renderNotification } from "../src/notify.js";

/**
 * #451 (#171): a TICKET_ISSUED email queued before a recorded
 * refund carries the refund subject (#379) and the do-not-fly
 * guard (#405), but its opening still read "Vé cho đơn … đã được
 * xuất." and printed the masked documents + itinerary link bare,
 * guard below the total. Mirrors the PROVIDER_PAID_HELD opening
 * (#401) and the web reference-only documents note (#423): with a
 * recorded refund (either rail, partial or full) the opening
 * names the refund and the documents/link are reference-only.
 * No refund keeps the prior wording; the gateway rail never
 * claims the agency holds the money.
 */

const brand = { brandName: "Muse Travel", supportChannelLabel: "Hỗ trợ Muse" };
const base = {
  maskedOrderCode: "OTA•••56",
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

describe("#451 TICKET_ISSUED opening follows recorded refund", () => {
  it.each([
    ["agency partial", agencyPartial],
    ["agency full", agencyFull],
    ["gateway partial", gatewayPartial],
    ["gateway full", gatewayFull],
  ] as const)("%s: opening names refund, documents/link reference-only",
    (_case, payload) => {
      const { body } = renderNotification("TICKET_ISSUED", payload, brand, link);
      const lines = body.split("\n");
      expect(lines[0]).toContain("đã có khoản hoàn được ghi nhận");
      expect(lines[0]).not.toMatch(/đã được xuất\.$/);
      expect(body).toContain("chỉ để đối chiếu");
      // Reference-only qualifier sits with the documents/link,
      // above the total and the #405 guard.
      expect(body.indexOf("chỉ để đối chiếu"))
        .toBeLessThan(body.indexOf("Tổng tiền"));
    });

  it.each([
    ["agency", agencyPartial],
    ["gateway", gatewayPartial],
  ] as const)("partial (%s): guard kept, no new-trip invite",
    (_rail, payload) => {
      const { body } = renderNotification("TICKET_ISSUED", payload, brand, link);
      expect(body).toContain(
        "chưa dựa vào vé/hành trình này để bay cho tới khi bộ phận hỗ trợ xác nhận");
      expect(body).toContain("KHÔNG thanh toán lại");
      expect(body).not.toContain("đặt lại chuyến mới");
    });

  it("gateway refund never claims the agency holds the money", () => {
    const { body } = renderNotification(
      "TICKET_ISSUED", gatewayPartial, brand, link);
    expect(body).toContain("qua cổng thanh toán");
    expect(body).not.toContain("hoàn thủ công qua agency");
  });

  it("no refund recorded: prior opening/documents/link unchanged", () => {
    const { body } = renderNotification(
      "TICKET_ISSUED", { ...base, providerPaid: true }, brand, link);
    expect(body).toContain("đã được xuất.");
    expect(body).toContain("Chứng từ vé (che một phần): ***1234.");
    expect(body).toContain(`Xem hành trình tại: ${link.link}`);
    expect(body).not.toContain("chỉ để đối chiếu");
    expect(body).not.toContain("khoản hoàn được ghi nhận");
  });
});
