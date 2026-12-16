import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { orderTotalLabel } from "../src/logic.js";

/** #481: after #475/#477/#479 the service-fee labels (order facts,
 *  OTP-lookup facts, Retrieve total line) still printed bare once a
 *  refund was recorded — readable as a fee still due. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

const BASES = ["Trong đó phí dịch vụ", "Phí dịch vụ đã gồm trong tổng",
  "phí dịch vụ"];

describe("#481 service-fee labels follow recorded refund", () => {
  it("recorded refund (partial or full) is reference-only", () => {
    for (const stage of ["refunded", "refund-processing"]) {
      for (const base of BASES) {
        expect(orderTotalLabel({ confirmation: { stage } }, base))
          .toBe(`${base} (chỉ để đối chiếu)`);
      }
    }
  });

  it("no recorded refund keeps the prior label", () => {
    for (const base of BASES) {
      expect(orderTotalLabel({}, base)).toBe(base);
      expect(orderTotalLabel({ confirmation: null }, base)).toBe(base);
      for (const stage of ["ticketed", "payment-received", "held"]) {
        expect(orderTotalLabel({ confirmation: { stage } }, base))
          .toBe(base);
      }
    }
  });

  it("order + lookup facts route the fee label through the helper", () => {
    expect(app.match(
      /orderTotalLabel\(order, p\.config\.serviceFeeDisplay === "separate"/g))
      .toHaveLength(2);
    expect(app).not.toContain(
      '<dt>{p.config.serviceFeeDisplay === "separate"');
  });

  it("retrieve total line routes the fee label through the helper", () => {
    expect(app).toContain('orderTotalLabel(p.order, "phí dịch vụ")');
    expect(app).not.toContain('{" · "}phí dịch vụ:');
  });
});
