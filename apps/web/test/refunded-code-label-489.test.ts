import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { orderTotalLabel } from "../src/logic.js";

/** #489: after #475–#487 the money labels gained "(chỉ để đối
 *  chiếu)" once a refund was recorded, but the code labels on the
 *  order banners (held/ticketed/partial hold code + PNR) and the
 *  awaiting panel's provider booking code still printed bare —
 *  readable as codes still usable for check-in next to the refund
 *  banner's do-not-fly guard (lookup already notes it, #435). */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

describe("#489 code labels follow recorded refund", () => {
  it("hold/PNR/provider-code labels are reference-only after refund", () => {
    for (const stage of ["refunded", "refund-processing"]) {
      for (const base of ["Mã giữ chỗ", "Mã đặt chỗ (PNR)",
        "Mã đơn phía hãng"]) {
        expect(orderTotalLabel({ confirmation: { stage } }, base))
          .toBe(`${base} (chỉ để đối chiếu)`);
      }
    }
    expect(orderTotalLabel({}, "Mã giữ chỗ")).toBe("Mã giữ chỗ");
    expect(orderTotalLabel({ confirmation: null }, "Mã đặt chỗ (PNR)"))
      .toBe("Mã đặt chỗ (PNR)");
  });

  it("order banners and awaiting panel route labels via the helper", () => {
    expect(app).toContain('orderTotalLabel(order, "Mã giữ chỗ")');
    expect(app).toContain('orderTotalLabel(order, "Mã đặt chỗ (PNR)")');
    expect(app).toContain('orderTotalLabel(order, "Mã đơn phía hãng")');
    expect(app).not.toContain("<p>Mã giữ chỗ:");
    expect(app).not.toContain("<p>Mã đặt chỗ (PNR):");
    expect(app).not.toContain("<dt>Mã đơn phía hãng</dt>");
  });
});
