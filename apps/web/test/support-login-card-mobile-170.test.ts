import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 59: thẻ đăng nhập bàn hỗ trợ mobile <=767px.
 *  Source assertions cùng phong cách các slice trước; QA độc
 *  lập đo viewport. */
const app = readFileSync(new URL("../src/SupportScreen.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 59"));

describe("#170 slice 59 support login card mobile", () => {
  it("gắn class, giữ nội dung và đăng nhập", () => {
    expect(app.match(/className="card support-login-card"/g)).toHaveLength(1);
    expect(app).toContain("Bàn hỗ trợ nội bộ");
    expect(app).toContain('id="support-token"');
    expect(app).toContain("Đăng nhập bàn hỗ trợ");
    expect(app).toContain("Về trang đặt vé");
  });

  it("chỉ mobile <=767px, loại trừ alert slice 49", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(".support-login-card > p:not(.alert) {");
    expect(slice).not.toContain(".support-login-card .alert");
  });

  it("thẻ bo 20 padding 18, h2 23px primary token", () => {
    expect(slice).toContain("border-radius: 20px; padding: 18px;");
    expect(slice).toContain("box-shadow: var(--shadow-card);");
    expect(slice).toContain("font-size: 23px; line-height: 1.3;");
    expect(slice).toContain("color: var(--primary);");
  });

  it("đoạn giới thiệu inset, nhãn/input/ghi chú dễ chạm đọc", () => {
    expect(slice).toContain("background: var(--bg); border: 1px solid var(--border);");
    expect(slice).toContain("border-radius: 14px; padding: 12px 14px; margin: 12px 0 0;");
    expect(slice).toContain("font-size: 15px; font-weight: 700;");
    expect(slice).toContain("min-block-size: 56px; border-radius: 14px; font-size: 16px;");
    expect(slice).toContain("font-size: 14px; line-height: 1.55;");
  });

  it("nút xếp dọc full-width, không màu cứng", () => {
    expect(slice).toContain("flex-direction: column; margin-top: 18px;");
    expect(slice).toContain("width: 100%; min-block-size: 56px; border-radius: 14px;");
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
  });
});
