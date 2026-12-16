import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { supportTotalLabel } from "../src/logic.js";

/** #493: after #491 the support list/detail/timeline PNR and deadline
 *  labels gained "(chỉ để đối chiếu)" once a refund was recorded, but
 *  the per-leg PNR in the support detail leg list stayed bare (noted
 *  out of scope in QA #492) — readable as a PNR still usable to fly,
 *  against the do-not-fly/do-not-pay guard. */
const support = readFileSync(
  new URL("../src/SupportScreen.tsx", import.meta.url), "utf8");

describe("#493 support per-leg PNR label follows recorded refund", () => {
  it("label is reference-only once any refund is recorded", () => {
    expect(supportTotalLabel({ refundedTotalVnd: 1 }, "PNR"))
      .toBe("PNR (chỉ để đối chiếu)");
    expect(supportTotalLabel({ refundedTotalVnd: 0 }, "PNR")).toBe("PNR");
    expect(supportTotalLabel(undefined, "PNR")).toBe("PNR");
  });

  it("leg list routes the PNR label via the helper", () => {
    expect(support).toContain(
      "supportTotalLabel(detail.operations.payment, \"PNR\")");
    expect(support).not.toContain("` · PNR ${leg.pnrMasked}`");
  });
});
