import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { orderTotalLabel, supportTotalLabel } from "../src/logic.js";

/** #485: after #475/#477/#479/#481/#483 the price-delta suffix
 *  still printed bare — "(chênh +X so với lúc đặt)" in the held
 *  banner and "(chênh +X)" in the support detail — next to totals
 *  already marked reference-only once a refund was recorded.
 *  A bare delta reads as an amount still to collect/refund. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const support = readFileSync(
  new URL("../src/SupportScreen.tsx", import.meta.url), "utf8");

describe("#485 price-delta label follows recorded refund", () => {
  it("held banner delta is reference-only on recorded refund", () => {
    for (const stage of ["refunded", "refund-processing"]) {
      expect(orderTotalLabel({ confirmation: { stage } },
        "chênh +100.000đ so với lúc đặt"))
        .toBe("chênh +100.000đ so với lúc đặt (chỉ để đối chiếu)");
    }
    expect(orderTotalLabel({}, "chênh +100.000đ so với lúc đặt"))
      .toBe("chênh +100.000đ so với lúc đặt");
    expect(app).toContain("orderTotalLabel(order,");
    expect(app).not.toContain("so với lúc đặt)</>");
  });

  it("support delta is reference-only once any refund recorded", () => {
    expect(supportTotalLabel({ refundedTotalVnd: 1 }, "chênh +100.000đ"))
      .toBe("chênh +100.000đ (chỉ để đối chiếu)");
    expect(supportTotalLabel({ refundedTotalVnd: 0 }, "chênh +100.000đ"))
      .toBe("chênh +100.000đ");
    expect(supportTotalLabel(undefined, "chênh +100.000đ"))
      .toBe("chênh +100.000đ");
    expect(support).not.toContain("` (chênh ${");
  });
});
