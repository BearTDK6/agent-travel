import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 32: thanh công cụ kết quả mobile app-like.
 *  Source assertions cùng phong cách các slice trước; QA độc lập đo
 *  viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 32"));

describe("#170 slice 32 thanh công cụ kết quả mobile", () => {
  it("giữ nguyên markup/aria/handler Bộ lọc, chip sắp xếp, Xem thêm", () => {
    expect(app).toContain('className="btn ghost filter-toggle"');
    expect(app).toContain('aria-expanded={filtersOpen} aria-controls="results-filters"');
    expect(app).toContain("Bộ lọc{activeFilterCount > 0");
    expect(app).toContain('aria-pressed={sort === o.id}');
    expect(app).toContain('className="btn ghost show-more" onClick={showMore}');
    expect(app).toContain("Xem thêm {page.nextCount} chuyến (còn {page.hiddenCount} chuyến chưa hiện)");
  });

  it("chỉ <=767px, desktop giữ nút Bộ lọc ẩn + panel luôn hiện", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(css).toContain(".filter-toggle { display: none; }");
    expect(css).toContain(".show-more { width: 100%; margin-bottom: var(--space-4); }");
  });

  it("nút Bộ lọc 56px bo 14 tint primary, icon trang trí, expanded nền primary", () => {
    expect(slice).toContain(".btn.ghost.filter-toggle {");
    expect(slice).toContain("min-height: 56px; border-radius: 14px;");
    expect(slice).toContain("font-size: 16px; font-weight: 700; color: var(--primary);");
    expect(slice).toContain(
      "background: color-mix(in srgb, var(--primary) 8%, var(--surface));",
    );
    expect(slice).toContain(
      "border-color: color-mix(in srgb, var(--primary) 35%, var(--border));",
    );
    expect(slice).toContain('content: "≡" / "";');
    expect(slice).toContain('content: "›" / "";');
    expect(slice).toContain('.filter-toggle[aria-expanded="true"] {');
    expect(slice).toContain("background: var(--primary); color: var(--surface);");
  });

  it("chip sắp xếp 48px chữ 15px, active có bóng", () => {
    expect(slice).toContain(".sort-chip {");
    expect(slice).toContain("min-height: 48px; padding: 10px 18px;");
    expect(slice).toContain("font-size: 15px; border-width: 1.5px;");
    expect(slice).toContain(".sort-chip.active { box-shadow: var(--shadow-card); }");
  });

  it("Xem thêm 56px viền dashed tint primary, reduced-motion tắt scale", () => {
    expect(slice).toContain(".btn.ghost.show-more {");
    expect(slice).toContain("border: 1.5px dashed var(--border);");
    expect(slice).toContain(
      "border-color: color-mix(in srgb, var(--primary) 38%, var(--border));",
    );
    expect(slice).toContain('content: "↓" / "";');
    expect(slice).toContain(
      "@media (max-width: 767px) and (prefers-reduced-motion: reduce)",
    );
    expect(slice).toContain(".filter-toggle:active, .show-more:active { transform: none; }");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
  });
});
