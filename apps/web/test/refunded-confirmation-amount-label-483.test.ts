import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { orderTotalLabel } from "../src/logic.js";

/** #483: after #475/#477/#479/#481 the confirmation panel still
 *  printed a bare "Số tiền máy chủ ghi nhận: …" once a refund was
 *  recorded — readable as an amount still due under the refund
 *  banner. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

const BASE = "Số tiền máy chủ ghi nhận";

describe("#483 confirmation amount label follows recorded refund", () => {
  it("recorded refund (partial or full) is reference-only", () => {
    for (const stage of ["refunded", "refund-processing"]) {
      expect(orderTotalLabel({ confirmation: { stage } }, BASE))
        .toBe(`${BASE} (chỉ để đối chiếu)`);
    }
  });

  it("no recorded refund keeps the prior label", () => {
    expect(orderTotalLabel({}, BASE)).toBe(BASE);
    expect(orderTotalLabel({ confirmation: null }, BASE)).toBe(BASE);
    for (const stage of ["ticketed", "payment-received", "held"]) {
      expect(orderTotalLabel({ confirmation: { stage } }, BASE)).toBe(BASE);
    }
  });

  it("confirmation panel routes the amount label through the helper", () => {
    expect(app).toContain(
      'orderTotalLabel({ confirmation: c }, "Số tiền máy chủ ghi nhận")');
    expect(app).not.toContain("<p>Số tiền máy chủ ghi nhận:");
  });
});
