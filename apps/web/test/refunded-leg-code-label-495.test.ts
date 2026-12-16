import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { orderTotalLabel } from "../src/logic.js";

/** #495: after #475–#493 the money/code labels on banners, the
 *  awaiting panel, lookup and support gained "(chỉ để đối chiếu)"
 *  once a refund was recorded, but the per-leg PNR/hold-code labels
 *  in OrderLegsPanel and the Retrieve comparison panel still
 *  printed bare — readable as codes still usable for check-in. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

describe("#495 per-leg code labels follow recorded refund", () => {
  it("PNR/hold-code labels are reference-only after refund", () => {
    for (const stage of ["refunded", "refund-processing"]) {
      for (const base of ["PNR", "mã giữ chỗ"]) {
        expect(orderTotalLabel({ confirmation: { stage } }, base))
          .toBe(`${base} (chỉ để đối chiếu)`);
      }
    }
    expect(orderTotalLabel({}, "PNR")).toBe("PNR");
    expect(orderTotalLabel({ confirmation: null }, "mã giữ chỗ"))
      .toBe("mã giữ chỗ");
  });

  it("legs panel routes labels via refundReferenceOnly", () => {
    expect(app).toContain(
      'PNR{p.refundReferenceOnly ? " (chỉ để đối chiếu)" : ""}:');
    expect(app).toContain(
      'mã giữ chỗ{p.refundReferenceOnly ? " (chỉ để đối chiếu)" : ""}:');
    expect(app).not.toContain("· PNR: <strong");
    expect(app).not.toContain("· mã giữ chỗ: <strong");
  });

  it("retrieve panel routes labels via the helper", () => {
    expect(app).toContain('orderTotalLabel(p.order, "PNR")');
    expect(app).toContain('orderTotalLabel(p.order, "mã giữ chỗ")');
  });
});
