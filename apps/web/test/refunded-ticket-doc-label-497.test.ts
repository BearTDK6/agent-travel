import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { supportTotalLabel } from "../src/logic.js";

/** #497: after #475–#495 the money/code/deadline labels gained
 *  "(chỉ để đối chiếu)" once a refund was recorded, but the ticket
 *  document labels still printed bare — the confirmation panel
 *  heading/rows ("chứng từ từng khách", "chứng từ ***") and the
 *  support detail/list document labels — readable as a ticket
 *  still usable for check-in. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const support = readFileSync(
  new URL("../src/SupportScreen.tsx", import.meta.url), "utf8");

describe("#497 ticket document labels follow recorded refund", () => {
  it("support document labels are reference-only after refund", () => {
    expect(supportTotalLabel({ refundedTotalVnd: 1 }, "Chứng từ (đã che)"))
      .toBe("Chứng từ (đã che) (chỉ để đối chiếu)");
    expect(supportTotalLabel({ refundedTotalVnd: 1 }, "chứng từ"))
      .toBe("chứng từ (chỉ để đối chiếu)");
    expect(supportTotalLabel({ refundedTotalVnd: 0 }, "Chứng từ (đã che)"))
      .toBe("Chứng từ (đã che)");
    expect(supportTotalLabel(undefined, "chứng từ")).toBe("chứng từ");
  });

  it("confirmation panel routes doc labels via docRefundNote", () => {
    expect(app).toContain(
      'chứng từ từng khách{docRefundNote ? " (chỉ để đối chiếu)" : ""}');
    expect(app).toContain(
      'chứng từ{docRefundNote ? " (chỉ để đối chiếu)" : ""} <strong>');
    expect(app).not.toContain("— chứng từ từng khách</h4>");
    expect(app).not.toContain("? <>chứng từ <strong>");
  });

  it("support screen routes doc labels via the helper", () => {
    expect(support).toContain(
      'supportTotalLabel(detail.operations.payment, "Chứng từ (đã che)")');
    expect(support).toContain(
      'supportTotalLabel(c.operations.payment, "chứng từ")');
    expect(support).not.toContain("<dt>Chứng từ (đã che)</dt>");
  });
});
