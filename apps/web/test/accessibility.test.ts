import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isProviderPaid, orderStatusGuidance, orderTrackingView } from "../src/logic.js";

/** OTA-048: every order state has a next step and never loses the
 *  order-code reference; keyboard/mobile affordances stay in the
 *  shipped source (source assertions, same style as OTA-046/047). */

const full = {
  status: "HELD", holdCode: "HOLD1", pnr: "PNR123", bookedTotalPriceVnd: 1_000_000,
};

describe("orderStatusGuidance (OTA-048)", () => {
  it.each([
    "DRAFT", "PENDING", "HELD", "PARTIAL", "UNKNOWN", "SUPPORT_REVIEW",
    "EXPIRED", "REJECTED", "SOMETHING_NEW", "",
  ])("status %s always has a label and a non-empty next step", (status) => {
    const g = orderStatusGuidance({ status });
    expect(g.label.trim().length).toBeGreaterThan(0);
    expect(g.nextStep.trim().length).toBeGreaterThan(20);
  });

  it("fully confirmed HELD may pay; every other state may not", () => {
    expect(orderStatusGuidance(full).mayPay).toBe(true);
    for (const order of [
      { status: "HELD" }, // incomplete confirmation
      { ...full, paymentBlocked: true },
      { ...full, scheduleChanged: true },
      { ...full, priceMismatch: true },
      { status: "PARTIAL" }, { status: "UNKNOWN" },
      { status: "PENDING" }, { status: "EXPIRED" },
      { status: "REJECTED" }, { status: "DRAFT" },
      { status: "SOMETHING_NEW", holdCode: "X", pnr: "Y", bookedTotalPriceVnd: 1 },
    ]) expect(orderStatusGuidance(order).mayPay).toBe(false);
  });

  it("uncertain states forbid re-booking in flags and wording", () => {
    for (const status of ["PENDING", "PARTIAL", "UNKNOWN", "SUPPORT_REVIEW", "SOMETHING_NEW"]) {
      const g = orderStatusGuidance({ status });
      expect(g.doNotRebook).toBe(true);
      expect(g.nextStep).toContain("không đặt lại");
    }
    expect(orderStatusGuidance({ status: "HELD" }).doNotRebook).toBe(true);
  });

  it("terminal states point at searching again, keeping the code for support", () => {
    for (const status of ["EXPIRED", "REJECTED", "DRAFT"]) {
      const g = orderStatusGuidance({ status });
      expect(g.doNotRebook).toBe(false);
      expect(g.nextStep).toContain("mã đơn");
    }
  });

  it("BE nextStep wins when present; blank BE wording falls back", () => {
    expect(orderStatusGuidance({ status: "UNKNOWN", nextStep: "Chờ hỗ trợ gọi lại." }).nextStep)
      .toBe("Chờ hỗ trợ gọi lại.");
    expect(orderStatusGuidance({ status: "UNKNOWN", nextStep: "   " }).nextStep)
      .toContain("không đặt lại");
    expect(orderStatusGuidance({ status: "UNKNOWN", nextStep: null }).nextStep.length)
      .toBeGreaterThan(20);
  });

  it("#171 provider-paid HELD: no second payment, guidance says so", () => {
    const paid = { ...full, providerPaymentStatus: "PAID" };
    expect(isProviderPaid(paid)).toBe(true);
    expect(isProviderPaid({ ...full, providerPaymentStatus: "PENDING_PAYMENT" })).toBe(false);
    expect(isProviderPaid({ ...paid, pnr: null })).toBe(false);
    expect(orderTrackingView(paid)).toMatchObject({
      category: "held", showPayment: false, shouldPoll: true, doNotRebook: true,
    });
    const g = orderStatusGuidance({
      ...paid, nextStep: "Đã giữ chỗ — chưa thu tiền, thanh toán trước hạn.",
    });
    expect(g.mayPay).toBe(false);
    expect(g.nextStep).toContain("không thanh toán lại");
    expect(g.nextStep).not.toContain("chưa thu tiền");
  });

  it("lookup view (no holdCode) is held only when confirmationComplete", () => {
    const lookup = { status: "HELD", pnr: "PNR123", bookedTotalPriceVnd: 1_000_000 };
    expect(orderStatusGuidance(lookup).label).toContain("một phần");
    const g = orderStatusGuidance({ ...lookup, confirmationComplete: true });
    expect(g.label).toContain("thành công");
    expect(g.mayPay).toBe(true);
    // Blocked payment still wins over confirmationComplete.
    expect(orderStatusGuidance({
      ...lookup, confirmationComplete: true, priceMismatch: true,
    }).mayPay).toBe(false);
  });
});

describe("OTA-048 source affordances", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

  it("price-change modal traps focus, Esc exits safely, focus returns", () => {
    expect(app).toContain('aria-describedby="pc-desc"');
    expect(app).toContain("data-modal-safe");
    expect(app).toContain('e.key === "Escape"');
    expect(app).toContain("modalReturnFocus");
  });

  it("airport picker is a keyboard combobox", () => {
    expect(app).toContain('role="combobox"');
    expect(app).toContain('role="listbox"');
    expect(app).toContain("aria-activedescendant");
    expect(app).toContain('"ArrowDown"');
  });

  it("order load failure keeps the order reference on screen", () => {
    expect(app).toContain("Chưa tải được đơn hàng");
    expect(app).toContain("Mã trên đường dẫn");
    expect(app).toContain("Bước tiếp theo");
  });

  it("countdown is not inside a live region; status is announced once", () => {
    expect(app).not.toContain('<div aria-live="polite">\n          <div className="status-banner info">');
    // QA #109: the per-second quote countdown must not be live either.
    expect(app).not.toContain('aria-live="polite">Báo giá giữ tới');
    expect(app).toContain('className="visually-hidden" role="status"');
  });

  it("skip link, focus-visible and 44px targets ship in CSS", () => {
    expect(app).toContain("skip-link");
    expect(css).toContain(":focus-visible");
    // OTA-009: the 44px target is the --touch-target token now.
    expect(css).toContain("--touch-target: 44px");
    expect(css).toContain(".chip {\n  min-height: var(--touch-target);");
    expect(css).toContain("@media (max-width: 640px)");
  });
});
