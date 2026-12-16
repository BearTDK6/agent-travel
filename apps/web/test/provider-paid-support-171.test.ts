import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  SUPPORT_PROVIDER_PAID_NOTICE, supportPayByLabel,
  supportProviderPaidAmountVnd, supportProviderPaidNotHeld,
  supportTimeline,
} from "../src/logic.js";
import type { SupportOrderDetail } from "../src/types.js";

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

  it("payBy deadline is never a payment deadline once provider-paid", () => {
    // The stored deadline is the provider timeHold: staff must get
    // the hold confirmed by then, not chase the customer to pay.
    expect(supportPayByLabel({ state: "provider-paid-not-held" }))
      .toBe("Hạn xác nhận giữ chỗ");
    for (const state of ["none", "open", "expired", "paid", undefined]) {
      expect(supportPayByLabel(state ? { state } : undefined))
        .toBe("Hạn thanh toán");
    }
    const detail = {
      createdAt: "2026-12-16T01:00:00.000Z",
      supportEscalatedAt: null, lastRetrievedAt: null,
      holdUntil: null, payBy: "2026-12-16T18:00:00.000Z",
      operations: { payment: { state: "provider-paid-not-held",
        resultAt: null } },
      notes: [],
    } as unknown as SupportOrderDetail;
    expect(supportTimeline(detail).map((e) => e.label))
      .toEqual(["Tạo đơn", "Hạn xác nhận giữ chỗ"]);
    const screen = readFileSync(
      new URL("../src/SupportScreen.tsx", import.meta.url), "utf8");
    // List + detail both label the deadline through the helper.
    expect(screen.match(/supportPayByLabel\(/g)).toHaveLength(2);
  });

  it("console labels agency-held money instead of recordable refund", () => {
    const screen = readFileSync(
      new URL("../src/SupportScreen.tsx", import.meta.url), "utf8");
    // #367: wording moved into supportAgencyMoneyView so a recorded
    // agency refund changes it; the screen renders through the helper.
    expect(screen).toContain("supportAgencyMoneyView(");
    expect(screen).toContain(".heldLabel");
    expect(screen).toContain(".listSuffix");
    expect(screen).toContain(".notice");
  });
});
