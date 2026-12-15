import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 72: vỏ thẻ Tra cứu đơn mobile <=767px. Source
 *  assertions cùng phong cách các slice trước; QA đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 72"));

describe("#170 slice 72 lookup intro mobile", () => {
  it("thẻ tra cứu giữ nguyên markup + tiêu đề", () => {
    expect(app).toContain('className="card lookup-card"');
    expect(app).toContain("<h2>Tra cứu đơn hàng</h2>");
  });

  it("chỉ mobile <=767px, không cắt nội dung dài", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).toContain("overflow-wrap: anywhere; min-width: 0;");
  });

  it("vỏ thẻ có bóng cùng hệ thẻ bo 20", () => {
    expect(slice).toContain(".card.lookup-card {");
    expect(slice).toContain("box-shadow: var(--shadow-card);");
  });

  it("dòng giới thiệu inset bo 14 chữ 15/1.6 tabular", () => {
    expect(slice).toContain(".lookup-card > .muted {");
    expect(slice).toContain("background: var(--bg); border: 1px solid var(--border);");
    expect(slice).toContain("border-radius: 14px; padding: 12px 14px;");
    expect(slice).toContain("font-size: 15px; line-height: 1.6;");
    expect(slice).toContain("font-variant-numeric: tabular-nums;");
  });

  it("không màu cứng, không đụng biểu mẫu OTP", () => {
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
    expect(slice).not.toContain("#lookup-otp");
    expect(slice).not.toContain(".field");
    expect(slice).not.toContain(".modal-actions");
  });
});
