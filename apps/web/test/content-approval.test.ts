import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CHECKOUT_HOLD_NOTICE, HELD_NOT_PAID_NOT_TICKETED_NOTICE,
  orderStatusGuidance, serviceFeeNote,
} from "../src/logic.js";

/** OTA-013 (#14): customer copy must keep held / paid / ticketed
 *  apart, state the group total's fee treatment, and never
 *  hard-code brand or support channel (SystemConfig owns those).
 *  Final wording is pending PO/operations approval — see
 *  docs/content-approval.md. */

describe("held vs paid vs ticketed copy (OTA-013)", () => {
  it("held notice says not paid and not ticketed, in that order", () => {
    expect(HELD_NOT_PAID_NOT_TICKETED_NOTICE).toContain("chưa phải đã có vé");
    expect(HELD_NOT_PAID_NOT_TICKETED_NOTICE).toContain("chưa được thu tiền");
    expect(HELD_NOT_PAID_NOT_TICKETED_NOTICE).toContain("vé chưa được xuất");
  });

  it("checkout notice: holding charges nothing and is not a ticket", () => {
    expect(CHECKOUT_HOLD_NOTICE).toContain("chưa thu tiền");
    expect(CHECKOUT_HOLD_NOTICE).toContain("chưa phải có vé");
    expect(CHECKOUT_HOLD_NOTICE).toContain("Hạn giữ chỗ / thanh toán");
  });

  it("held guidance fallback repeats the distinction", () => {
    const g = orderStatusGuidance({
      status: "HELD", holdCode: "H1", pnr: "ABC123",
      bookedTotalPriceVnd: 1_000_000,
    });
    expect(g.nextStep).toContain("chưa thu tiền và chưa có vé");
    expect(g.mayPay).toBe(true);
  });

  it("expired guidance: no ticket, and paid travellers reconcile", () => {
    const g = orderStatusGuidance({ status: "EXPIRED" });
    expect(g.nextStep).toContain("chưa có vé");
    expect(g.nextStep).toContain("đừng thanh toán lại");
    expect(g.nextStep).toContain("liên hệ hỗ trợ kèm mã đơn");
  });
});

describe("serviceFeeNote (OTA-013)", () => {
  it("separate display itemises a real fee", () => {
    expect(serviceFeeNote("separate", 50_000)).toBe("separate");
  });
  it("included display still names the fee inside the total", () => {
    expect(serviceFeeNote("included", 50_000)).toBe("included");
  });
  it("zero / missing fee reads as no note, never a 0₫ line", () => {
    expect(serviceFeeNote("separate", 0)).toBeNull();
    expect(serviceFeeNote("included", 0)).toBeNull();
    expect(serviceFeeNote("separate", null)).toBeNull();
    expect(serviceFeeNote("included", undefined)).toBeNull();
  });
  it("non-finite fee reads as no note, never NaN/∞ ₫ (QA #150)", () => {
    expect(serviceFeeNote("separate", Number.NaN)).toBeNull();
    expect(serviceFeeNote("included", Number.POSITIVE_INFINITY)).toBeNull();
    expect(serviceFeeNote("separate", -50_000)).toBeNull();
  });
});

describe("customer screens carry the notices, brand stays in config", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

  it("held + checkout notices are rendered, not just defined", () => {
    expect(app).toContain("HELD_NOT_PAID_NOT_TICKETED_NOTICE}");
    // #171: provider-paid HELD renders the paid notice instead.
    expect(app).toContain("PROVIDER_PAID_NOT_TICKETED_NOTICE");
    expect(app).toContain("{CHECKOUT_HOLD_NOTICE}");
  });

  it("quote expiry is never worded as the hold deadline", () => {
    expect(app).toContain("Hạn giữ giá của báo giá");
    expect(app).toContain("chưa phải hạn giữ chỗ/thanh toán");
    expect(app).not.toContain("Báo giá giữ tới");
  });

  it("every pre-ticket banner says no ticket yet (QA #150)", () => {
    // partial / processing / not-sent / unrecognised-status banners
    expect(app).toContain("đơn chưa có vé");
    expect(app).toContain("chưa thu tiền và chưa có vé; tải lại trang");
    expect(app).toContain("chưa phát sinh thanh toán và chưa có vé");
    expect(app).toContain("chưa xác định được và chưa có vé");
  });

  it("comparison fee row hides when no package has a fee (QA #150)", () => {
    expect(app).toContain("rows.some((r) => serviceFeeNote(");
  });

  it("no hard-coded brand or support channel in the customer UI", () => {
    expect(app).not.toContain("Muse Travel");
    expect(app).not.toContain("Hỗ trợ Muse");
    expect(app).toContain("config.supportChannelLabel");
    expect(app).toContain("config.brandName");
  });
});
