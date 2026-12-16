import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  SUPPORT_PROVIDER_PAID_NOTICE, supportProviderPaidAmountVnd,
  supportProviderPaidNotHeld,
} from "../src/logic.js";

/** #171: support must tell agency-held QR money (manual agency
 *  cancel/refund, no API) apart from gateway money that can be
 *  recorded as refunded in-system. */
describe("#171 provider-paid support notice", () => {
  it("reads the agency-held amount only when positive and finite", () => {
    expect(supportProviderPaidAmountVnd({ providerPaidAmountVnd: 1_940_362 }))
      .toBe(1_940_362);
    expect(supportProviderPaidAmountVnd({ providerPaidAmountVnd: 0 })).toBe(0);
    expect(supportProviderPaidAmountVnd({})).toBe(0);
    expect(supportProviderPaidAmountVnd(undefined)).toBe(0);
    expect(supportProviderPaidAmountVnd({ providerPaidAmountVnd: -5 })).toBe(0);
    expect(supportProviderPaidAmountVnd(
      { providerPaidAmountVnd: Number.NaN })).toBe(0);
  });

  it("notice states manual agency flow and no automatic refund", () => {
    expect(SUPPORT_PROVIDER_PAID_NOTICE).toContain("agency/provider giữ");
    expect(SUPPORT_PROVIDER_PAID_NOTICE).toContain("Không có API hủy/hoàn");
    expect(SUPPORT_PROVIDER_PAID_NOTICE).toContain("thủ công qua agency");
    expect(SUPPORT_PROVIDER_PAID_NOTICE).toContain("không hứa khách hoàn tự động");
  });

  it("provider-paid-not-held is recognised by state, not amount", () => {
    expect(supportProviderPaidNotHeld(
      { state: "provider-paid-not-held" })).toBe(true);
    expect(supportProviderPaidNotHeld({ state: "paid" })).toBe(false);
    expect(supportProviderPaidNotHeld({ state: "none" })).toBe(false);
    expect(supportProviderPaidNotHeld({})).toBe(false);
    expect(supportProviderPaidNotHeld(undefined)).toBe(false);
  });

  it("detail never prints 0đ collected for provider-paid-not-held", () => {
    const screen = readFileSync(
      new URL("../src/SupportScreen.tsx", import.meta.url), "utf8");
    // No amount is asserted for this state: the detail rows say so
    // instead of "Đã thu 0đ" / "Còn có thể ghi hoàn 0đ", and the
    // manual-agency notice is not gated on a positive amount.
    expect(screen).toContain("Chưa xác nhận số tiền agency giữ");
    expect(screen).toContain("supportProviderPaidNotHeld(");
  });

  it("console labels agency-held money instead of recordable refund", () => {
    const screen = readFileSync(
      new URL("../src/SupportScreen.tsx", import.meta.url), "utf8");
    expect(screen).toContain("Agency đang giữ (hoàn thủ công)");
    expect(screen).toContain("agency giữ tiền (hoàn thủ công)");
    expect(screen).toContain("SUPPORT_PROVIDER_PAID_NOTICE");
    // Gateway orders keep the original recordable-refund label.
    expect(screen).toContain("Còn có thể ghi hoàn");
  });
});
