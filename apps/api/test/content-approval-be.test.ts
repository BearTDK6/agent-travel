/**
 * OTA-013 (#14) D5: BE nextStep wording must never imply paid/ticketed
 * before it is true. Approved per PO delegation 2026-12-12.
 */
import { describe, expect, it } from "vitest";
import { orderPresentation } from "../src/domain.js";

describe("OTA-013 BE nextStep wording", () => {
  it("DRAFT/HELD/UNKNOWN/REJECTED/EXPIRED say not paid / no ticket yet", () => {
    for (const status of ["DRAFT", "HELD", "UNKNOWN", "REJECTED", "EXPIRED"] as const) {
      const { nextStep } = orderPresentation(status);
      expect(nextStep).toContain("chưa có vé");
      expect(nextStep).not.toContain("hoàn tất đặt vé");
    }
    expect(orderPresentation("HELD").nextStep).toContain("chưa thu tiền");
    expect(orderPresentation("EXPIRED").nextStep).toContain("không thanh toán lại");
  });
  it("only TICKETED claims a ticket exists", () => {
    expect(orderPresentation("TICKETED").nextStep).toContain("Vé đã được xuất");
  });
});
