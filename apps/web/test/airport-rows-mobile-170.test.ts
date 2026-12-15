import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 46: hàng sân bay trong bottom-sheet mobile <=767px.
 *  Source assertions cùng phong cách các slice trước;
 *  QA độc lập đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 46"));

describe("#170 slice 46 hàng sân bay mobile", () => {
  it("giữ markup sheet, listbox/option và chip mã cũ", () => {
    expect(app).toContain('className="airport-sheet-head"');
    expect(app).toContain('className="airport-sheet-search"');
    expect(app).toContain('<ul className="dropdown" role="listbox"');
    expect(app).toContain('aria-selected={i === activeIdx}');
    expect(app).toContain('<strong>{a.city}</strong> <span className="code">{a.code}</span>');
    expect(app).toContain('className="muted airport-sheet-empty"');
  });

  it("chỉ mobile <=767px, tiêu đề primary 19 và nút đóng pill inset", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain("font-size: 19px; line-height: 1.3; color: var(--primary);");
    expect(slice).toContain("background: var(--bg); border-radius: 999px;");
    expect(slice).toContain("outline: 3px solid var(--primary); outline-offset: 2px;");
  });

  it("ô tìm 56 bo 14 chữ 16 chống zoom iOS", () => {
    expect(slice).toContain("min-height: 56px; border-radius: 14px; font-size: 16px;");
  });

  it("hàng sân bay thẻ inset bo 14, thành phố 17/700, chip mã pill tint", () => {
    expect(slice).toContain("min-height: 64px; padding: 12px 14px; border-radius: 14px;");
    expect(slice).toContain("background: var(--bg); font-size: 16px; line-height: 1.45;");
    expect(slice).toContain(".airport-sheet .dropdown button strong { font-size: 17px; font-weight: 700; }");
    expect(slice).toContain("background: color-mix(in srgb, var(--primary) 12%, var(--surface));");
    expect(slice).toContain("margin-top: 2px; font-size: 14px; line-height: 1.5;");
  });

  it("hàng active tint + viền trái inset, rỗng khối inset, reduced-motion", () => {
    expect(slice).toContain("background: color-mix(in srgb, var(--primary) 10%, var(--surface));");
    expect(slice).toContain("box-shadow: inset 4px 0 0 var(--primary);");
    expect(slice).toContain("background: var(--bg); border-radius: 14px; padding: 16px;");
    expect(slice).toContain("@media (max-width: 767px) and (prefers-reduced-motion: reduce)");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
  });
});
