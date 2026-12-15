import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 41: thẻ Tra cứu đơn mobile <=767px.
 *  Source assertions cùng phong cách các slice trước;
 *  QA độc lập đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 41"));

describe("#170 slice 41 thẻ Tra cứu đơn mobile", () => {
  it("giữ nguyên markup tra cứu + OTP và aria-invalid", () => {
    expect(app).toContain('<section className="card lookup-card">');
    expect(app).toContain("<h2>Tra cứu đơn hàng</h2>");
    expect(app).toContain('id="lookup-code"');
    expect(app).toContain('id="lookup-otp"');
    expect(app).toContain("aria-invalid={!!fieldErrors.code}");
    expect(app).toContain("Gửi mã OTP");
  });

  it("chỉ mobile <=767px, thẻ bo 20 h2 23px primary", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(".card.lookup-card { border-radius: 20px; padding: 18px; }");
    expect(slice).toContain(".lookup-card h2 {");
    expect(slice).toContain("font-size: 23px; line-height: 1.3; color: var(--primary);");
    expect(slice).toContain("font-size: 15px; line-height: 1.6;");
  });

  it("nhãn 15/700, input bo 14, aria-invalid viền danger 2px", () => {
    expect(slice).toContain(".lookup-card .field label { font-size: 15px; font-weight: 700; }");
    expect(slice).toContain("border-radius: 14px; padding: 12px 14px;");
    expect(slice).toContain('.lookup-card .field input[aria-invalid="true"] {');
    expect(slice).toContain("border: 2px solid var(--danger);");
    expect(slice).toContain(".lookup-card .field-error { font-size: 15px; line-height: 1.5; }");
  });

  it("OTP nền inset viền primary, đếm ngược tabular, nút >=56", () => {
    expect(slice).toContain(".lookup-card .field #lookup-otp {");
    expect(slice).toContain("background: var(--bg); border: 2px solid var(--primary);");
    expect(slice).toContain("font-variant-numeric: tabular-nums;");
    expect(slice).toContain(".lookup-card .alert {");
    expect(slice).toContain("min-height: 56px; border-radius: 14px;");
  });

  it("không ellipsis/màu cứng trong slice, nội dung dài anywhere", () => {
    expect(slice).toContain("overflow-wrap: anywhere;");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
  });
});
