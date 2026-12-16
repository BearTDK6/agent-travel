import { describe, expect, it } from "vitest";
import { renderNotification } from "../src/notify.js";

/**
 * #361 (#171): a recorded manual agency refund (#349) must outrank
 * the provider-paid email variants — an email queued before the
 * refund was recorded and sent after it must not invite a manual
 * cancel/refund that already happened, nor forbid rebooking once
 * the refund is fully recorded. Partial refunds name the recorded
 * amount and keep support on the remainder. Gateway money alone
 * never gets agency wording.
 */

const brand = { brandName: "Muse Travel", supportChannelLabel: "Hỗ trợ Muse" };
const payload = {
  maskedOrderCode: "OTA•••56",
  route: "HAN → SGN",
  departureAt: "2026-12-22T08:00:00+07:00",
  totalPriceVnd: 970_181,
  holdUntil: null,
  providerPaid: true,
};
const full = {
  ...payload,
  agencyRefundedTotalVnd: 970_181,
  agencyRefundFullyRecorded: true,
};
const partial = {
  ...payload,
  agencyRefundedTotalVnd: 400_000,
  agencyRefundFullyRecorded: false,
};

describe("renderNotification agency refund recorded (#361)", () => {
  it.each([
    "ORDER_REJECTED",
    "ORDER_PARTIAL",
    "SCHEDULE_CHANGED",
    "PRICE_MISMATCH",
    "ORDER_EXPIRED",
  ] as const)("%s: fully refunded reads recorded, rebook allowed", (kind) => {
    const { body } = renderNotification(kind, full, brand);
    expect(body).toContain("đã được ghi nhận hoàn thủ công qua agency");
    expect(body).toContain("đặt lại chuyến mới");
    expect(body).not.toContain("không đặt lại");
    expect(body).not.toContain("Nếu cần hủy/hoàn");
    expect(body).not.toContain("về tài khoản");
  });

  it.each([
    "ORDER_REJECTED",
    "ORDER_EXPIRED",
  ] as const)("%s: partial refund names amount, support keeps remainder", (kind) => {
    const { body } = renderNotification(kind, partial, brand);
    expect(body).toContain("Một phần tiền đã trả qua hãng/agency");
    expect(body).toContain("400.000");
    expect(body).toContain("KHÔNG thanh toán lại");
    expect(body).not.toContain("đặt lại chuyến mới");
  });

  it("PROVIDER_PAID_HELD / NOT_HELD fully refunded drop cancel invite", () => {
    for (const kind of ["PROVIDER_PAID_HELD", "PROVIDER_PAID_NOT_HELD"] as const) {
      const { body } = renderNotification(kind, full, brand);
      expect(body).toContain("đã được ghi nhận hoàn thủ công qua agency");
      expect(body).not.toContain("Nếu cần hủy/hoàn");
      expect(body).not.toContain("không đặt lại");
    }
  });

  it("TICKET_ISSUED fully refunded warns not to fly on the itinerary", () => {
    const { body } = renderNotification("TICKET_ISSUED", full, brand, {
      link: "https://example.com/i/token",
      expiresAt: "2026-12-23T01:00:00.000Z",
    });
    expect(body).toContain("đã được ghi nhận hoàn thủ công qua agency");
    expect(body).toContain("không dựa vào vé/hành trình này để bay");
    expect(body).not.toContain("đang do hãng/agency giữ");
  });

  it("TICKET_ISSUED partial refund keeps remainder with support", () => {
    const { body } = renderNotification("TICKET_ISSUED", partial, brand, {
      link: "https://example.com/i/token",
      expiresAt: "2026-12-23T01:00:00.000Z",
    });
    expect(body).toContain("Một phần tiền đã trả qua hãng/agency");
    expect(body).not.toContain("không dựa vào vé/hành trình này để bay");
  });

  it("no refund recorded: provider-paid wording unchanged", () => {
    const { body } = renderNotification("ORDER_EXPIRED", payload, brand);
    expect(body).toContain("qua kênh của hãng/agency");
    expect(body).toContain("thủ công qua agency");
    expect(body).not.toContain("ghi nhận hoàn");
  });

  it("gateway money alone never gets agency refund wording", () => {
    const { body } = renderNotification("ORDER_EXPIRED", {
      ...payload,
      providerPaid: false,
      recordedPayment: true,
      agencyRefundedTotalVnd: 970_181,
      agencyRefundFullyRecorded: true,
    }, brand);
    expect(body).not.toContain("hoàn thủ công qua agency");
    expect(body).toContain("đã được ghi nhận thanh toán");
  });

  // #379: subject follows the recorded refund like the body (#361).
  it.each([
    "ORDER_REJECTED",
    "ORDER_PARTIAL",
    "SCHEDULE_CHANGED",
    "PRICE_MISMATCH",
    "ORDER_EXPIRED",
    "PROVIDER_PAID_HELD",
    "PROVIDER_PAID_NOT_HELD",
  ] as const)("%s: fully refunded subject reads recorded refund", (kind) => {
    const { subject } = renderNotification(kind, full, brand);
    expect(subject).toContain("Agency đã ghi nhận hoàn thủ công đủ đơn");
    expect(subject).not.toContain("Vé điện tử");
    expect(subject).not.toContain("Đã ghi nhận thanh toán");
  });

  it("TICKET_ISSUED fully/partial refund subject, no e-ticket claim", () => {
    const link = {
      link: "https://example.com/i/token",
      expiresAt: "2026-12-23T01:00:00.000Z",
    };
    expect(renderNotification("TICKET_ISSUED", full, brand, link).subject)
      .toContain("hoàn thủ công đủ");
    const partialSubject =
      renderNotification("TICKET_ISSUED", partial, brand, link).subject;
    expect(partialSubject).toContain("hoàn thủ công một phần");
    expect(partialSubject).not.toContain("Vé điện tử");
  });

  it("no refund / gateway-only: subject unchanged", () => {
    expect(renderNotification("PROVIDER_PAID_HELD", payload, brand).subject)
      .toContain("Đã ghi nhận thanh toán và giữ chỗ");
    expect(renderNotification("ORDER_EXPIRED", {
      ...payload,
      providerPaid: false,
      recordedPayment: true,
      agencyRefundedTotalVnd: 970_181,
      agencyRefundFullyRecorded: true,
    }, brand).subject).toContain("đã hết hạn giữ chỗ");
  });
});
