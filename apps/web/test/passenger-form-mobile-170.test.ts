import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 22: thẻ form hành khách + liên hệ mobile app-like.
 *  Source assertions cùng phong cách các slice trước; QA độc lập
 *  đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 22"));

describe("#170 slice 22 passenger + contact form mobile", () => {
  it("giữ nguyên cấu trúc form, autofill và aria", () => {
    expect(app).toContain('<fieldset key={i} className="passenger-form">');
    expect(app).toContain('autoComplete="family-name"');
    expect(app).toContain('autoComplete="email"');
    expect(app).toContain("Tên hiển thị trên đơn:");
    expect(app).toContain("<h2>Thông tin liên hệ</h2>");
  });

  it("thẻ hành khách/liên hệ bo 16 padding 16, h2 20px trên mobile", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(".checkout-grid > div > .card { border-radius: 16px; padding: 16px; }");
    expect(slice).toContain(".checkout-grid > div > .card > h2 { font-size: 20px;");
  });

  it("từng hành khách là thẻ inset, legend 17px/800 màu primary", () => {
    expect(slice).toContain(".passenger-form {");
    expect(slice).toContain("border-radius: 16px; padding: 16px; margin-bottom: 14px;");
    expect(slice).toContain("background: var(--bg);");
    expect(slice).toContain("padding: 0 8px; font-size: 17px; font-weight: 800;");
    expect(slice).toContain("color: var(--primary); overflow-wrap: anywhere;");
  });

  it("label/lỗi inline 15px, ô aria-invalid viền danger 2px", () => {
    expect(slice).toContain(".checkout-grid .form-grid { gap: 14px; }");
    expect(slice).toContain(".checkout-grid .field label { font-size: 15px; }");
    expect(slice).toContain(".checkout-grid .field-error { font-size: 15px; line-height: 1.5; }");
    expect(slice).toContain('.checkout-grid input[aria-invalid="true"],');
    expect(slice).toContain("border-width: 2px; border-color: var(--danger);");
  });

  it("tên hiển thị dài xuống dòng, không cắt/tràn", () => {
    expect(slice).toContain(".passenger-form > p.muted { font-size: 15px;");
    expect(slice).toContain(".passenger-form > p.muted strong { overflow-wrap: anywhere; }");
  });
});
