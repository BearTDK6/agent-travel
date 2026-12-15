import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 66: chân trang mobile <=767px. Source assertions
 *  cùng phong cách các slice trước; QA độc lập đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 66"));

describe("#170 slice 66 footer mobile", () => {
  it("chân trang giữ nguyên markup thương hiệu/điều khoản/hỗ trợ", () => {
    expect(app.match(/className="container footer"/g)).toHaveLength(1);
    expect(app).toContain("Bản demo dữ liệu giả lập");
    expect(app).toContain("config.supportChannelLabel");
  });

  it("chỉ mobile <=767px, không cắt nội dung dài", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).toContain("overflow-wrap: anywhere; min-width: 0;");
  });

  it("vỏ thẻ inset bo 20 padding 18 cùng hệ thẻ lân cận", () => {
    expect(slice).toContain(".container.footer {");
    expect(slice).toContain("background: var(--surface); border: 1px solid var(--border);");
    expect(slice).toContain("border-radius: 20px; padding: 18px; width: calc(100% - 32px);");
    expect(slice).toContain("margin: 4px 16px calc(20px + env(safe-area-inset-bottom));");
    expect(slice).toContain("box-shadow: var(--shadow-card);");
  });

  it("chữ 15/1.6 tabular, liên kết pill inset màu token", () => {
    expect(slice).toContain("font-size: 15px; line-height: 1.6;");
    expect(slice).toContain("font-variant-numeric: tabular-nums;");
    expect(slice).toContain(".footer a {");
    expect(slice).toContain("background: var(--bg); border: 1px solid var(--border);");
    expect(slice).toContain("border-radius: 999px; padding: 10px 14px; margin: 4px 2px;");
    expect(slice).toContain("color: var(--primary); font-weight: 700;");
  });

  it("focus rõ, reduced-motion tắt transition, không màu cứng", () => {
    expect(slice).toContain(".footer a:focus-visible {");
    expect(slice).toContain("outline: 3px solid var(--primary); outline-offset: 2px;");
    expect(slice).toContain("@media (max-width: 767px) and (prefers-reduced-motion: reduce)");
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
  });
});
