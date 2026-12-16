import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 36: chi tiết ca hỗ trợ (timeline + ghi chú) mobile
 *  <=767px. Source assertions cùng phong cách các slice trước;
 *  QA độc lập đo viewport. */
const support = readFileSync(
  new URL("../src/SupportScreen.tsx", import.meta.url),
  "utf8",
);
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 36"));

describe("#170 slice 36 chi tiết ca hỗ trợ mobile", () => {
  it("giữ nguyên markup timeline/ghi chú và ô thêm ghi chú", () => {
    expect(support).toContain('<ol className="support-timeline">');
    // #503: heading is reference-only after a recorded refund.
    expect(support).toContain(
      '<h4>{supportTotalLabel(detail.operations.payment, "Dòng thời gian")}</h4>');
    expect(support).toContain("<h4>Ghi chú</h4>");
    expect(support).toContain('<ul className="support-notes">');
    expect(support).toContain('<label htmlFor="support-note">Thêm ghi chú</label>');
  });

  it("chỉ mobile <=767px, tiêu đề mục rõ cấp bậc theo token primary", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(".support-grid h3 {");
    expect(slice).toContain("font-size: 19px; line-height: 1.35;");
    expect(slice).toContain(".support-grid h4 {");
    expect(slice).toContain("font-size: 17px; line-height: 1.4; margin: 20px 0 10px;");
    expect(slice).toContain("color: var(--primary);");
  });

  it("timeline chữ 15-16px, thời gian 14px tabular, không cắt nội dung", () => {
    expect(slice).toContain(".support-timeline strong {");
    expect(slice).toContain("font-size: 16px; line-height: 1.45;");
    expect(slice).toContain(".support-timeline small {");
    expect(slice).toContain("font-size: 14px; line-height: 1.5;");
    expect(slice).toContain("font-variant-numeric: tabular-nums;");
    expect(slice).toContain(".support-timeline p {");
    expect(slice).toContain("font-size: 15px; line-height: 1.55;");
    expect(slice).toContain("overflow-wrap: anywhere;");
  });

  it("thẻ ghi chú nền token, author/thời gian/nội dung dễ đọc", () => {
    expect(slice).toContain(".support-notes li {");
    expect(slice).toContain("background: var(--bg); padding: 12px 14px;");
    expect(slice).toContain(".support-notes strong {");
    expect(slice).toContain(".support-notes small {");
    expect(slice).toContain("display: block; margin-top: 2px; font-size: 14px;");
    expect(slice).toContain(".support-notes p {");
    expect(slice).toContain("margin-top: 6px; font-size: 15px; line-height: 1.55;");
  });

  it("ô ghi chú label 15px, textarea bo góc, không ellipsis/màu cứng", () => {
    expect(slice).toContain(".support-grid .field label { font-size: 15px; }");
    expect(slice).toContain("#support-note { border-radius: 14px; line-height: 1.55; }");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
  });
});
