import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 37: lưới thông tin ca hỗ trợ (.support-grid
 *  .order-facts) mobile <=767px. Source assertions cùng phong
 *  cách các slice trước; QA độc lập đo viewport. */
const support = readFileSync(
  new URL("../src/SupportScreen.tsx", import.meta.url),
  "utf8",
);
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 37"));

describe("#170 slice 37 lưới thông tin ca hỗ trợ mobile", () => {
  it("giữ nguyên markup hai lưới order-facts trong chi tiết ca", () => {
    expect(support).toContain('<dl className="order-facts">');
    // #491/#503/#509: labels reference-only after a recorded refund.
    expect(support).toContain(
      '<dt>{supportTotalLabel(detail.operations.payment, "PNR (đã che)")}</dt>');
    expect(support).toContain(
      '<dt>{supportTotalLabel(detail.operations.payment, "Liên hệ (đã che)")}</dt>');
    expect(support).toContain(
      '<h4>{supportTotalLabel(detail.operations.payment, "Vận hành tiền / vé")}</h4>');
    // #171: refundable label is conditional — agency-held QR money
    // (manual agency refund) vs gateway money recordable in-system.
    // #367: the conditional label comes from supportAgencyMoneyView.
    expect(support).toContain("supportAgencyMoneyView(");
    expect(support).toContain(".heldLabel");
  });

  it("chỉ mobile <=767px, lưới 2 cột thẻ mini nền token bo 14", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(".support-grid .order-facts {");
    expect(slice).toContain("grid-template-columns: 1fr 1fr; gap: 10px;");
    expect(slice).toContain(".support-grid .order-facts > div {");
    expect(slice).toContain("background: var(--bg); border: 1px solid var(--border);");
    expect(slice).toContain("border-radius: 14px; padding: 10px 12px; min-width: 0;");
  });

  it("nhãn dt uppercase 13/700 giãn chữ, không cắt nội dung", () => {
    expect(slice).toContain(".support-grid .order-facts dt {");
    expect(slice).toContain("font-size: 13px; font-weight: 700; line-height: 1.4;");
    expect(slice).toContain("text-transform: uppercase; letter-spacing: .04em;");
    expect(slice).toContain("overflow-wrap: anywhere;");
  });

  it("giá trị dd 16/1.45 tabular, bỏ break-all, mã/tiền dài xuống dòng", () => {
    expect(slice).toContain(".support-grid .order-facts dd {");
    expect(slice).toContain("margin-top: 2px; font-size: 16px; line-height: 1.45;");
    expect(slice).toContain("font-variant-numeric: tabular-nums;");
    expect(slice).toContain("word-break: normal; overflow-wrap: anywhere;");
  });

  it("không ellipsis/màu cứng trong slice", () => {
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
  });
});
