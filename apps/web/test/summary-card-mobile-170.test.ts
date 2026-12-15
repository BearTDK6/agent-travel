import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 62: thẻ tóm tắt chuyến bay mobile <=767px.
 *  Source assertions cùng phong cách các slice trước; QA độc
 *  lập đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 62"));

describe("#170 slice 62 summary card mobile", () => {
  it("gắn class đoạn gói cước, giữ nội dung thẻ tóm tắt", () => {
    expect(app.match(/className="summary-package"/g)).toHaveLength(1);
    expect(app).toContain("Tóm tắt chuyến bay");
    expect(app).toContain("Hạn giữ giá của báo giá");
  });

  it("chỉ mobile <=767px, đoạn gói + muted inset", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(".summary-card > .summary-package,");
    expect(slice).toContain(".summary-card > p.muted {");
    expect(slice).not.toContain("text-overflow: ellipsis");
  });

  it("thẻ bo 20 padding 18, h2 23px primary token", () => {
    expect(slice).toContain(".checkout-grid .summary-card {");
    expect(slice).toContain("border-radius: 20px; padding: 18px;");
    expect(slice).toContain("box-shadow: var(--shadow-card);");
    expect(slice).toContain("font-size: 23px; line-height: 1.3;");
    expect(slice).toContain("color: var(--primary);");
  });

  it("đoạn inset chữ 15/1.6 tabular, không cắt nội dung dài", () => {
    expect(slice).toContain("background: var(--bg); border: 1px solid var(--border);");
    expect(slice).toContain("border-radius: 14px; padding: 12px 14px; margin: 12px 0 0;");
    expect(slice).toContain("font-size: 15px; line-height: 1.6;");
    expect(slice).toContain("font-variant-numeric: tabular-nums;");
    expect(slice).toContain("overflow-wrap: anywhere");
    expect(slice).toContain(".summary-card > .summary-package strong { font-weight: 800; }");
  });

  it("không màu cứng, không đụng breakdown/total/đồng ý", () => {
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
    expect(slice).not.toContain(".breakdown");
    expect(slice).not.toContain(".total-line");
    expect(slice).not.toContain(".terms");
  });
});
