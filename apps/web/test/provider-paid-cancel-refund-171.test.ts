import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  PROVIDER_PAID_CANCEL_REFUND_NOTICE, isProviderPaid,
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
    expect(app).toContain("isProviderPaid(order) && (\n              <p>{PROVIDER_PAID_CANCEL_REFUND_NOTICE}");
    expect(app).toContain(
      'order.status === "HELD" && isProviderPaid(order) && (');
    // Support channel comes from SystemConfig, never hard-coded.
    expect(app).toContain("p.config.supportChannelLabel");
    expect(app).toContain("p.config.supportPhone");
    expect(app).toContain("p.config.supportEmail");
  });
});
