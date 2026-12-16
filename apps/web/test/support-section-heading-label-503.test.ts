import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { supportTotalLabel } from "../src/logic.js";

/** #503: after #475–#501 the money/code/deadline/document labels and
 *  customer-side headings gained "(chỉ để đối chiếu)" once a refund
 *  was recorded, but the support case-detail section headings stayed
 *  bare — "Vận hành tiền / vé", "Hành khách (đã che)", "Chặng bay",
 *  "Dòng thời gian" — readable as a ticket still in force next to the
 *  refund banner. "Ghi chú" stays operational after a refund. */
const support = readFileSync(
  new URL("../src/SupportScreen.tsx", import.meta.url), "utf8");

describe("#503 support section headings follow recorded refund", () => {
  it("headings are reference-only once any refund is recorded", () => {
    expect(supportTotalLabel({ refundedTotalVnd: 1 }, "Vận hành tiền / vé"))
      .toBe("Vận hành tiền / vé (chỉ để đối chiếu)");
    expect(supportTotalLabel({ refundedTotalVnd: 1 }, "Chặng bay"))
      .toBe("Chặng bay (chỉ để đối chiếu)");
    expect(supportTotalLabel({ refundedTotalVnd: 0 }, "Dòng thời gian"))
      .toBe("Dòng thời gian");
    expect(supportTotalLabel(undefined, "Hành khách (đã che)"))
      .toBe("Hành khách (đã che)");
  });

  it("detail routes the four headings via the helper, none bare", () => {
    for (const base of [
      "Vận hành tiền / vé", "Hành khách (đã che)",
      "Chặng bay", "Dòng thời gian",
    ]) {
      expect(support).toContain(
        `supportTotalLabel(detail.operations.payment, "${base}")`);
      expect(support).not.toContain(`<h4>${base}</h4>`);
    }
    expect(support).toContain("<h4>Ghi chú</h4>");
  });
});
