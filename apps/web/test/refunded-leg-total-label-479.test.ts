import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { orderTotalLabel } from "../src/logic.js";

/** #479: after #475/#477 the Retrieve comparison panel and the
 *  per-leg panel still printed bare total/fare labels once a refund
 *  was recorded — readable as an amount still due / a live fare. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

describe("#479 leg/retrieve total labels follow recorded refund", () => {
  it("recorded refund (partial or full) is reference-only", () => {
    for (const stage of ["refunded", "refund-processing"]) {
      for (const base of ["Tổng đơn", "tổng hãng xác nhận",
        "tiền vé chiều này"]) {
        expect(orderTotalLabel({ confirmation: { stage } }, base))
          .toBe(`${base} (chỉ để đối chiếu)`);
      }
    }
  });

  it("no recorded refund keeps the prior label", () => {
    for (const base of ["Tổng đơn", "tổng hãng xác nhận",
      "tiền vé chiều này"]) {
      expect(orderTotalLabel({}, base)).toBe(base);
      expect(orderTotalLabel({ confirmation: null }, base)).toBe(base);
      for (const stage of ["ticketed", "payment-received", "held"]) {
        expect(orderTotalLabel({ confirmation: { stage } }, base))
          .toBe(base);
      }
    }
  });

  it("retrieve panel routes its three labels through the helper", () => {
    expect(app).toContain('orderTotalLabel(p.order, "Tổng đơn")');
    expect(app).toContain(
      'orderTotalLabel(p.order, "tổng hãng xác nhận")');
    expect(app).toContain(
      'orderTotalLabel(p.order, "tiền vé chiều này")');
    expect(app).not.toContain("<p>Tổng đơn:");
    expect(app).not.toContain("· tổng hãng xác nhận:");
  });

  it("per-leg panel marks the leg fare reference-only after refund", () => {
    expect(app).toContain("refundReferenceOnly?: boolean");
    expect(app).toContain(
      'p.refundReferenceOnly ? " (chỉ để đối chiếu)" : ""');
    // Both call sites (order screen + OTP lookup) pass the flag.
    expect(app.match(
      /refundReferenceOnly=\{Boolean\(recordedRefundBanner\(order\)\)\}/g))
      .toHaveLength(2);
    expect(app).not.toContain("· tiền vé chiều này: {formatVnd(r.totalPriceVnd)}");
  });
});
