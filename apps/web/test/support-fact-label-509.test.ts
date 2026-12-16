import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { supportTotalLabel } from "../src/logic.js";

/** #509: after #475–#507 the money/code/deadline/document labels,
 *  customer headings and support section headings gained
 *  "(chỉ để đối chiếu)" once a refund was recorded, but the support
 *  case-detail fact labels stayed bare — "Tiền"/"Vé" especially
 *  read as money/ticket still in force next to the refund banner.
 *  "Đã ghi hoàn" is the refund fact itself and stays bare. */
const support = readFileSync(
  new URL("../src/SupportScreen.tsx", import.meta.url), "utf8");
const BASES = [
  "Tuyến", "Ngày bay", "Liên hệ (đã che)", "Lần kiểm tra cuối",
  "Người phụ trách", "Tiền", "Vé", "Hàng chờ",
];

describe("#509 support fact labels follow recorded refund", () => {
  it("fact labels are reference-only once any refund is recorded", () => {
    for (const base of BASES) {
      expect(supportTotalLabel({ refundedTotalVnd: 1 }, base))
        .toBe(`${base} (chỉ để đối chiếu)`);
      expect(supportTotalLabel({ refundedTotalVnd: 0 }, base))
        .toBe(base);
    }
    expect(supportTotalLabel(undefined, "Tiền")).toBe("Tiền");
  });

  it("detail routes the eight labels via the helper, none bare", () => {
    for (const base of BASES) {
      expect(support).toContain(
        `supportTotalLabel(detail.operations.payment, "${base}")`);
      expect(support).not.toContain(`<dt>${base}</dt>`);
    }
    expect(support).toContain("<dt>Đã ghi hoàn</dt>");
  });
});
