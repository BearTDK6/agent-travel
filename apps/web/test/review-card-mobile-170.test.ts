import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 60: thẻ rà soát cuối mobile <=767px.
 *  Source assertions cùng phong cách các slice trước; QA độc
 *  lập đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 60"));

describe("#170 slice 60 review card mobile", () => {
  it("gắn class, giữ nội dung rà soát", () => {
    expect(app.match(/className="card review-card"/g)).toHaveLength(1);
    expect(app).toContain("Rà soát cuối trước khi giữ chỗ");
    expect(app).toContain("Liên hệ nhận thông tin đơn");
    expect(app).toContain("Hạn giữ giá của báo giá");
  });

  it("chỉ mobile <=767px, đoạn trực tiếp inset", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(".review-card > p {");
    expect(slice).not.toContain("text-overflow: ellipsis");
  });

  it("thẻ bo 20 padding 18, h2 23px primary token", () => {
    expect(slice).toContain("border-radius: 20px; padding: 18px;");
    expect(slice).toContain("box-shadow: var(--shadow-card);");
    expect(slice).toContain("font-size: 23px; line-height: 1.3;");
    expect(slice).toContain("color: var(--primary);");
  });

  it("đoạn inset chữ 15/1.6 tabular, strong 800", () => {
    expect(slice).toContain("background: var(--bg); border: 1px solid var(--border);");
    expect(slice).toContain("border-radius: 14px; padding: 12px 14px; margin: 12px 0 0;");
    expect(slice).toContain("font-size: 15px; line-height: 1.6;");
    expect(slice).toContain("font-variant-numeric: tabular-nums;");
    expect(slice).toContain(".review-card > p strong { font-weight: 800; }");
  });

  it("bảng giá giữ khoảng cách, không màu cứng", () => {
    expect(slice).toContain(".review-card .compare { margin-top: 16px; }");
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
  });
});
