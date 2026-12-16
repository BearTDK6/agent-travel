import { describe, expect, it } from "vitest";
import { renderNotification } from "../src/notify.js";

/**
 * #455 (#171): ORDER_REJECTED / ORDER_EXPIRED emails queued before
 * a recorded refund carry the refund subject (#379), the refund
 * line + do-not-fly guard (#449) and drop the follow-up when
 * fully recorded (#393), but the opening still only read "the
 * airline could not hold" / "the hold expired" without naming
 * the refund — the same gap #453 fixed for ORDER_PARTIAL /
 * SCHEDULE_CHANGED / PRICE_MISMATCH. With a recorded refund
 * (either rail, partial or full) the opening names it; no refund
 * keeps the prior wording; the gateway rail never claims the
 * agency holds the money.
 */

const brand = { brandName: "Muse Travel", supportChannelLabel: "Hỗ trợ Muse" };
const base = {
  maskedOrderCode: "OTA•••56",
  route: "HAN → SGN",
  departureAt: "2026-12-22T08:00:00+07:00",
  totalPriceVnd: 970_181,
  holdUntil: null,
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

describe("#455 rejected/expired opening follows recorded refund", () => {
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
      }
    });

  it.each([
    ["agency", agencyPartial],
    ["gateway", gatewayPartial],
  ] as const)("partial (%s): guard kept, no new-trip invite",
    (_rail, payload) => {
      for (const kind of kinds) {
        const { body } = renderNotification(kind, payload, brand);
        expect(body).toContain(
          "chưa dựa vào đơn này để làm thủ tục bay");
        expect(body).toContain("KHÔNG thanh toán lại");
        expect(body).not.toContain("đặt lại chuyến mới");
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
    const rejected = renderNotification(
      "ORDER_REJECTED", { ...base, providerPaid: true }, brand).body;
    expect(rejected.split("\n")[0]).toContain("chưa giữ được chỗ");
    const expired = renderNotification(
      "ORDER_EXPIRED", { ...base, providerPaid: true }, brand).body;
    expect(expired.split("\n")[0]).toContain("đã hết hạn giữ chỗ");
    for (const body of [rejected, expired]) {
      expect(body).not.toContain("khoản hoàn được ghi nhận");
    }
  });
});
