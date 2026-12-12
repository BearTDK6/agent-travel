/**
 * OTA-013 (#14) D5: BE nextStep wording must never imply paid/ticketed
 * before it is true. Approved per PO delegation 2026-12-12.
 */
import { describe, expect, it } from "vitest";
import { orderPresentation } from "../src/domain.js";

describe("OTA-013 BE nextStep wording", () => {
  it("every unticketed status says not paid / no ticket yet", () => {
    for (const status of ["DRAFT", "PENDING", "HELD", "UNKNOWN", "REJECTED", "SUPPORT_REVIEW", "PARTIAL", "EXPIRED"] as const) {
      const { nextStep } = orderPresentation(status);
      expect(nextStep).toContain("chưa có vé");
      expect(nextStep).not.toContain("hoàn tất đặt vé");
    }
    expect(orderPresentation("HELD").nextStep).toContain("chưa thu tiền");
    expect(orderPresentation("EXPIRED").nextStep).toContain("không thanh toán lại");
    for (const opts of [{ priceMismatch: true }, { scheduleChanged: true }]) {
      const held = orderPresentation("HELD", opts).nextStep;
      expect(held).toContain("chưa thanh toán");
      expect(held).toContain("chưa có vé");
    }
  });
  it("only TICKETED claims a ticket exists", () => {
    expect(orderPresentation("TICKETED").nextStep).toContain("Vé đã được xuất");
  });
});
