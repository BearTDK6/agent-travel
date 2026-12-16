import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 51: hành khách (đã che) + chặng bay chi tiết ca
 *  hỗ trợ mobile <=767px. Source assertions cùng phong cách các
 *  slice trước; QA độc lập đo viewport. */
const support = readFileSync(
  new URL("../src/SupportScreen.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 51"));

describe("#170 slice 51 support lists mobile", () => {
  it("gắn class cho cả hai danh sách, giữ nội dung đã che", () => {
    expect(support).toContain('<ul className="support-passengers">');
    expect(support).toContain('<ul className="support-legs">');
    expect(support).toContain("{x.nameMasked} — {PASSENGER_LABEL[x.type] ?? x.type}");
    // #493: per-leg PNR label is reference-only after a recorded refund.
    expect(support).toContain(
      '? ` · ${supportTotalLabel(detail.operations.payment, "PNR")} ${leg.pnrMasked}`');
  });

  it("chỉ mobile <=767px, lưới một cột gap 10 không bullet", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(".support-grid .support-passengers,");
    expect(slice).toContain(".support-grid .support-legs {");
    expect(slice).toContain("list-style: none; margin: 0 0 12px; padding: 0;");
    expect(slice).toContain("display: grid; gap: 10px;");
  });

  it("mỗi mục thẻ inset bo 16 viền trái primary", () => {
    expect(slice).toContain(".support-grid .support-passengers li,");
    expect(slice).toContain(".support-grid .support-legs li {");
    expect(slice).toContain("background: var(--bg); border: 1px solid var(--border);");
    expect(slice).toContain("border-left: 5px solid var(--primary);");
    expect(slice).toContain("border-radius: 16px; padding: 12px 14px;");
  });

  it("chữ 15/1.6 tabular, nội dung dài xuống dòng không cắt", () => {
    expect(slice).toContain("font-size: 15px; line-height: 1.6;");
    expect(slice).toContain("font-variant-numeric: tabular-nums;");
    expect(slice).toContain("overflow-wrap: anywhere; min-width: 0;");
  });

  it("không ellipsis, không màu cứng", () => {
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
  });
});
