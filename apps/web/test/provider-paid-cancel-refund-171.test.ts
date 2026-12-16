import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  PROVIDER_PAID_CANCEL_REFUND_NOTICE, isProviderPaid,
  providerPaidCancelRefundVisible,
} from "../src/logic.js";

/** #171: a traveller who already paid via the provider QR must see
 *  that cancel/refund is a manual agency flow (no cancel/refund API,
 *  money held by the agency/airline) — never an implied in-page
 *  automatic refund, and never a promised amount or timeline. */
describe("#171 provider-paid cancel/refund notice", () => {
  it("states manual agency handling and no automatic refund", () => {
    expect(PROVIDER_PAID_CANCEL_REFUND_NOTICE)
      .toContain("hãng/agency giữ");
    expect(PROVIDER_PAID_CANCEL_REFUND_NOTICE)
      .toContain("thủ công qua agency");
    expect(PROVIDER_PAID_CANCEL_REFUND_NOTICE)
      .toContain("điều kiện gói cước");
    expect(PROVIDER_PAID_CANCEL_REFUND_NOTICE)
      .toContain("không hủy/hoàn tự động trên trang này");
    expect(PROVIDER_PAID_CANCEL_REFUND_NOTICE)
      .toContain("liên hệ hỗ trợ kèm mã đơn");
    // No promised amount/timeline: both are the agency's to confirm.
    expect(PROVIDER_PAID_CANCEL_REFUND_NOTICE)
      .toContain("do hãng/agency xác nhận");
  });

  it("#341: TICKETED provider-paid also gets the notice", () => {
    const ticketed = {
      status: "TICKETED", pnr: "ABC123", providerPaymentStatus: "DONE",
    };
    expect(providerPaidCancelRefundVisible(ticketed)).toBe(true);
    expect(providerPaidCancelRefundVisible(
      { ...ticketed, providerPaymentStatus: "PENDING_PAYMENT" }))
      .toBe(false);
    expect(providerPaidCancelRefundVisible(
      { ...ticketed, providerPaymentStatus: null })).toBe(false);
    expect(providerPaidCancelRefundVisible(
      { status: "HELD", pnr: "ABC123", providerPaymentStatus: "PAID" }))
      .toBe(true);
    expect(providerPaidCancelRefundVisible(
      { status: "HELD", pnr: null, providerPaymentStatus: "PAID" }))
      .toBe(false);
    expect(providerPaidCancelRefundVisible(
      { status: "EXPIRED", pnr: null, providerPaymentStatus: "PAID" }))
      .toBe(false);
  });

  it("#351: fully recorded agency refund hides the notice; partial keeps it", () => {
    const ticketed = {
      status: "TICKETED", pnr: "ABC123", providerPaymentStatus: "DONE",
    };
    expect(providerPaidCancelRefundVisible(
      { ...ticketed, confirmation: { stage: "refunded" } })).toBe(false);
    expect(providerPaidCancelRefundVisible({
      status: "HELD", pnr: "ABC123", providerPaymentStatus: "PAID",
      confirmation: { stage: "refunded" },
    })).toBe(false);
    // Partial manual refund: the remainder is still agency-handled.
    expect(providerPaidCancelRefundVisible(
      { ...ticketed, confirmation: { stage: "refund-processing" } }))
      .toBe(true);
    expect(providerPaidCancelRefundVisible(
      { ...ticketed, confirmation: { stage: "ticketed" } })).toBe(true);
    expect(providerPaidCancelRefundVisible(
      { ...ticketed, confirmation: null })).toBe(true);
  });

  it("only provider-paid HELD orders get the notice", () => {
    const paid = {
      status: "HELD", pnr: "ABC123", providerPaymentStatus: "PAID",
    };
    expect(isProviderPaid(paid)).toBe(true);
    expect(isProviderPaid(
      { ...paid, providerPaymentStatus: "PENDING_PAYMENT" })).toBe(false);
    expect(isProviderPaid({ ...paid, pnr: null })).toBe(false);
    expect(isProviderPaid({ ...paid, status: "AWAITING_PAYMENT" }))
      .toBe(false);
  });

  it("both customer screens render it with the SystemConfig channel", () => {
    const app = readFileSync(
      new URL("../src/App.tsx", import.meta.url), "utf8");
    // Import + held banner + read-only lookup screen.
    expect(app.split("PROVIDER_PAID_CANCEL_REFUND_NOTICE").length - 1)
      .toBeGreaterThanOrEqual(3);
    // Held banner + ticketed banner + lookup all gate on the helper.
    expect(app.split("providerPaidCancelRefundVisible(order) && (")
      .length - 1).toBe(3);
    // Support channel comes from SystemConfig, never hard-coded.
    expect(app).toContain("p.config.supportChannelLabel");
    expect(app).toContain("p.config.supportPhone");
    expect(app).toContain("p.config.supportEmail");
  });
});
