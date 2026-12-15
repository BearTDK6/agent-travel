import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 48: nội dung sheet hành khách & hạng ghế <=767px.
 *  Source assertions cùng phong cách các slice trước;
 *  QA độc lập đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 48"));

describe("#170 slice 48 sheet hành khách mobile", () => {
  it("giữ markup sheet, radiogroup hạng ghế và handler cũ", () => {
    expect(app).toContain('className="pax-sheet-head"');
    expect(app).toContain("<strong>Hành khách &amp; hạng ghế</strong>");
    expect(app).toContain('className="pax-cabin" role="radiogroup" aria-label="Hạng ghế"');
    expect(app).toContain('name="cabin-sheet"');
    expect(app).toContain("onChange={() => p.setCabinClass(o.id)}");
    expect(app).toContain('className="pax-sheet-actions"');
  });

  it("chỉ mobile <=767px, tiêu đề primary 19 và nút đóng pill inset", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain("font-size: 19px; line-height: 1.3; color: var(--primary);");
    expect(slice).toContain("background: var(--bg); border-radius: 999px;");
    expect(slice).toContain("outline: 3px solid var(--primary); outline-offset: 2px;");
  });

  it("khối hạng ghế thẻ inset bo 16, nhãn uppercase primary", () => {
    expect(slice).toContain("background: var(--bg); border-radius: 16px; padding: 14px;");
    expect(slice).toContain("font-size: 13px; font-weight: 800; letter-spacing: .04em;");
    expect(slice).toContain("text-transform: uppercase; color: var(--primary);");
  });

  it("hàng radio 56 bo 14 chữ 16, active tint token + viền trong", () => {
    expect(slice).toContain("min-height: 56px; padding: 12px 14px; border-radius: 14px;");
    expect(slice).toContain("background: var(--surface); font-size: 16px; line-height: 1.35;");
    expect(slice).toContain("background: color-mix(in srgb, var(--primary) 10%, var(--surface));");
    expect(slice).toContain("box-shadow: inset 0 0 0 1px var(--primary);");
    expect(slice).toContain("width: 22px; height: 22px; flex: none; margin: 0;");
  });

  it("ghi chú 14/1.5, footer 56 bo 14, reduced-motion, không màu cứng", () => {
    expect(slice).toContain("display: block; font-size: 14px; line-height: 1.5;");
    expect(slice).toContain("min-height: 56px; border-radius: 14px; font-size: 16px;");
    expect(slice).toContain("@media (max-width: 767px) and (prefers-reduced-motion: reduce)");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
  });
});
