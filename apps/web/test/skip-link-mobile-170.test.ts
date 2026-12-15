import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 43: skip-link + focus brand mobile <=767px.
 *  Source assertions cùng phong cách các slice trước;
 *  QA độc lập đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 43"));

describe("#170 slice 43 skip-link + focus brand mobile", () => {
  it("giữ markup skip-link và handler brand cũ", () => {
    expect(app).toContain('<a className="skip-link" href="#noi-dung">Bỏ qua tới nội dung chính</a>');
    expect(app).toContain('className="brand" onClick={handleLogoClick}');
  });

  it("chỉ mobile <=767px, skip-link pill >=48px theo safe-area", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain("left: max(16px, env(safe-area-inset-left));");
    expect(slice).toContain("max-width: calc(100vw - 32px);");
    expect(slice).toContain("min-height: 48px; padding: 12px 18px;");
    expect(slice).toContain("border-radius: 999px; box-shadow: var(--shadow-card);");
    expect(slice).toContain("font-size: 15px; line-height: 1.4; overflow-wrap: anywhere;");
  });

  it("skip-link chỉ hiện khi focus, cách mép trên theo safe-area", () => {
    expect(slice).toContain(".skip-link:focus, .skip-link:focus-visible {");
    expect(slice).toContain("top: calc(10px + env(safe-area-inset-top));");
    expect(slice).toContain("outline: 3px solid var(--primary); outline-offset: 2px;");
  });

  it("brand bo 14, focus-visible outline primary, brand-mark bo 12", () => {
    expect(slice).toContain(".brand { border-radius: 14px; }");
    expect(slice).toContain(".brand:focus-visible {");
    expect(slice).toContain(".brand-mark { border-radius: 12px; }");
  });

  it("reduced-motion tắt transition, không ellipsis/màu cứng", () => {
    expect(slice).toContain("@media (max-width: 767px) and (prefers-reduced-motion: reduce)");
    expect(slice).toContain(".skip-link { transition: none; }");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
  });
});
