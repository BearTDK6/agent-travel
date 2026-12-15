import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 61: thẻ form hành khách + liên hệ mobile <=767px.
 *  Source assertions cùng phong cách các slice trước; QA độc
 *  lập đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 61"));

describe("#170 slice 61 checkout form card mobile", () => {
  it("gắn class cho cả hai thẻ, giữ nội dung form", () => {
    expect(app.match(/className="card checkout-form-card"/g)).toHaveLength(2);
    expect(app).toContain("Thông tin hành khách");
    expect(app).toContain("Thông tin liên hệ");
    expect(app).toContain("Nhập họ tên đúng như giấy tờ tùy thân");
  });

  it("chỉ mobile <=767px, đoạn giới thiệu inset", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(".checkout-grid > div > .checkout-form-card > p.muted {");
    expect(slice).not.toContain("text-overflow: ellipsis");
  });

  it("thẻ bo 20 padding 18, cách nhau 16, h2 23px primary token", () => {
    expect(slice).toContain("border-radius: 20px; padding: 18px;");
    expect(slice).toContain("box-shadow: var(--shadow-card);");
    expect(slice).toContain(".checkout-form-card + .checkout-form-card { margin-top: 16px; }");
    expect(slice).toContain("font-size: 23px; line-height: 1.3;");
    expect(slice).toContain("color: var(--primary);");
  });

  it("đoạn inset chữ 15/1.6 tabular, không cắt nội dung dài", () => {
    expect(slice).toContain("background: var(--bg); border: 1px solid var(--border);");
    expect(slice).toContain("border-radius: 14px; padding: 12px 14px; margin: 12px 0 0;");
    expect(slice).toContain("font-size: 15px; line-height: 1.6;");
    expect(slice).toContain("font-variant-numeric: tabular-nums;");
    expect(slice).toContain("overflow-wrap: anywhere");
  });

  it("không màu cứng, không đụng fieldset/ô nhập/alert", () => {
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
    expect(slice).not.toContain(".passenger-form");
    expect(slice).not.toContain(".alert");
    expect(slice).not.toContain("input");
  });
});
