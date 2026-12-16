import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { orderTotalLabel, supportTotalLabel } from "../src/logic.js";

/** #487: after #475/#477/#479/#481/#483/#485 the paid-amount
 *  labels still printed bare once a refund was recorded — the
 *  partial-refund line "trên tổng đã thanh toán X" in the
 *  confirmation panel, and "Đã thu" / "đã thu X" in support.
 *  A bare paid amount reads as money still held/to settle next
 *  to totals already marked reference-only. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const support = readFileSync(
  new URL("../src/SupportScreen.tsx", import.meta.url), "utf8");

describe("#487 paid-amount label follows recorded refund", () => {
  it("confirmation partial-refund total is reference-only", () => {
    for (const stage of ["refunded", "refund-processing"]) {
      expect(orderTotalLabel({ confirmation: { stage } },
        "tổng đã thanh toán"))
        .toBe("tổng đã thanh toán (chỉ để đối chiếu)");
    }
    expect(orderTotalLabel({}, "tổng đã thanh toán"))
      .toBe("tổng đã thanh toán");
    expect(app).toContain(
      'orderTotalLabel({ confirmation: c }, "tổng đã thanh toán")');
    expect(app).not.toContain("trên tổng đã thanh toán");
  });

  it("support paid labels are reference-only once refund recorded", () => {
    expect(supportTotalLabel({ refundedTotalVnd: 1 }, "Đã thu"))
      .toBe("Đã thu (chỉ để đối chiếu)");
    expect(supportTotalLabel({ refundedTotalVnd: 0 }, "Đã thu"))
      .toBe("Đã thu");
    expect(supportTotalLabel(undefined, "Đã thu")).toBe("Đã thu");
    expect(support).toContain(
      'supportTotalLabel(detail.operations.payment, "Đã thu")');
    expect(support).not.toContain("<dt>Đã thu</dt>");
    expect(support).not.toContain("` · đã thu ${");
  });
});
