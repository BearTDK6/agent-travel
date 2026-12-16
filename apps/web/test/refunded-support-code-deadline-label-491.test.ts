import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { supportTotalLabel } from "../src/logic.js";

/** #491: after #475–#489 the customer money/code labels gained
 *  "(chỉ để đối chiếu)" once a refund was recorded, but the support
 *  screen still printed bare PNR and hold/pay deadline labels after
 *  a partial recorded refund (full refund already hides deadlines,
 *  #371) — readable as a PNR/deadline still usable to fly or pay,
 *  against the do-not-fly/do-not-pay guard. */
const support = readFileSync(
  new URL("../src/SupportScreen.tsx", import.meta.url), "utf8");
const logic = readFileSync(
  new URL("../src/logic.ts", import.meta.url), "utf8");

describe("#491 support PNR/deadline labels follow recorded refund", () => {
  it("labels are reference-only once any refund is recorded", () => {
    for (const base of ["PNR", "PNR (đã che)", "Hạn giữ chỗ",
      "Hạn thanh toán", "Hạn xác nhận giữ chỗ"]) {
      expect(supportTotalLabel({ refundedTotalVnd: 1 }, base))
        .toBe(`${base} (chỉ để đối chiếu)`);
      expect(supportTotalLabel({ refundedTotalVnd: 0 }, base)).toBe(base);
      expect(supportTotalLabel(undefined, base)).toBe(base);
    }
  });

  it("support list/detail and timeline route labels via the helper", () => {
    expect(support).toContain(
      'supportTotalLabel(c.operations.payment, "PNR")');
    expect(support).toContain(
      'supportTotalLabel(detail.operations.payment, "PNR (đã che)")');
    expect(support).toContain(
      'supportTotalLabel(detail.operations.payment, "Hạn giữ chỗ")');
    expect(support).not.toContain("<dt>PNR (đã che)</dt>");
    expect(support).not.toContain("<dt>Hạn giữ chỗ</dt>");
    expect(logic).toContain(
      'supportTotalLabel(detail.operations?.payment, "Hạn giữ chỗ")');
  });
});
