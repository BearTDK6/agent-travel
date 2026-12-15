import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 47: nội dung filter-sheet mobile <=767px.
 *  Source assertions cùng phong cách các slice trước;
 *  QA độc lập đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 47"));

describe("#170 slice 47 filter-sheet mobile", () => {
  it("giữ markup sheet, nhóm lọc và aria-pressed cũ", () => {
    expect(app).toContain('className="filter-sheet-head"');
    expect(app).toContain("<span>Hãng bay</span>");
    expect(app).toContain("<span>Khung giờ bay</span>");
    expect(app).toContain("aria-pressed={airlineFilter.has(code)}");
    expect(app).toContain("aria-pressed={bucketFilter.has(b.id)}");
    expect(app).toContain('className="filter-sheet-actions"');
  });

  it("chỉ mobile <=767px, tiêu đề primary 19 và nút đóng pill inset", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain("font-size: 19px; line-height: 1.3; color: var(--primary);");
    expect(slice).toContain("background: var(--bg); border-radius: 999px;");
    expect(slice).toContain("outline: 3px solid var(--primary); outline-offset: 2px;");
  });

  it("nhóm lọc thẻ inset bo 16, nhãn một hàng uppercase primary", () => {
    expect(slice).toContain("background: var(--bg); border-radius: 16px; padding: 14px;");
    expect(slice).toContain("flex: 1 1 100%; margin: 0; font-size: 13px; font-weight: 800;");
    expect(slice).toContain("letter-spacing: .04em; text-transform: uppercase;");
  });

  it("chip chạm 48 pill, active primary viền trong, select sort 52 chữ 16", () => {
    expect(slice).toContain("min-height: 48px; padding: 10px 16px; border-radius: 999px;");
    expect(slice).toContain("background: var(--surface); font-size: 15px; line-height: 1.35;");
    expect(slice).toContain("box-shadow: inset 0 0 0 2px var(--surface);");
    expect(slice).toContain("flex: 1 1 100%; min-height: 52px; border-radius: 14px;");
  });

  it("footer bo 14, sort inset chỉ 641-767px, reduced-motion", () => {
    expect(slice).toContain("border-radius: 14px; font-size: 16px; overflow-wrap: anywhere;");
    expect(slice).toContain("@media (min-width: 641px) and (max-width: 767px)");
    expect(slice).toContain("@media (max-width: 767px) and (prefers-reduced-motion: reduce)");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
  });
});
