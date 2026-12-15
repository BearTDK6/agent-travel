import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 6: bộ lọc kết quả thành bottom-sheet ở mobile.
 *  Source assertions (suite không có browser), cùng phong cách các
 *  slice trước; đo layout thật do QA độc lập kiểm chứng viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 6"));

describe("#170 slice 6 filter bottom-sheet", () => {
  it("backdrop chỉ render khi mở, chạm để đóng, desktop ẩn hẳn", () => {
    expect(app).toContain('className="filter-backdrop"');
    expect(app).toContain('aria-label="Đóng bộ lọc" onClick={closeFilters}');
    expect(slice).toContain(
      ".filter-backdrop, .filter-sheet-head, .filter-sheet-actions { display: none; }",
    );
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain("position: fixed; inset: 0; z-index: 25;");
  });

  it("sheet cố định đáy, bo góc trên, cuộn trong, safe-area, tay nắm", () => {
    expect(slice).toContain(".filters.open {");
    expect(slice).toContain("position: fixed; left: 0; right: 0; bottom: 0; z-index: 30;");
    expect(slice).toContain("max-height: 85dvh; overflow-y: auto;");
    expect(slice).toContain("border-radius: 20px 20px 0 0;");
    expect(slice).toContain("env(safe-area-inset-bottom)");
    expect(slice).toContain(".filters.open::before {");
    expect(slice).toContain("animation: filter-sheet-up .18s ease-out;");
    expect(slice).toContain("@media (prefers-reduced-motion: reduce)");
    expect(slice).toContain(".filters.open { animation: none; }");
  });

  it("header + nút đóng >=44px, mở sheet focus nút đóng, khóa cuộn nền mobile", () => {
    expect(app).toContain('className="filter-sheet-head"');
    expect(app).toContain("ref={filterCloseRef}");
    expect(app).toContain('window.matchMedia("(max-width: 767px)")');
    expect(app).toContain('document.body.style.overflow = "hidden"');
    expect(app).toContain("filterCloseRef.current?.focus({ preventScroll: true })");
    expect(slice).toContain("width: var(--touch-target); height: var(--touch-target);");
  });

  it("footer Xóa/Xem N chuyến thật; xóa inline chỉ còn desktop", () => {
    expect(app).toContain('className="filter-sheet-actions"');
    expect(app).toContain("disabled={!hasFilters}");
    expect(app).toContain("`Xem ${offers.length} chuyến`");
    expect(app).toContain('className="btn ghost clear-filters-inline"');
    expect(slice).toContain(".clear-filters-inline { display: none; }");
    expect(slice).toContain("position: sticky; bottom: 0;");
    expect(slice).toContain("min-height: 52px;");
  });

  it("Esc đóng + trả focus, logic lọc/chip giữ nguyên", () => {
    expect(app).toContain('e.key === "Escape" && filtersOpen');
    expect(app).toContain("filterToggleRef.current?.focus()");
    expect(app).toContain("aria-expanded={filtersOpen}");
    expect(app).toContain('aria-controls="results-filters"');
    expect(app).toContain("onClick={() => toggle(airlineFilter, code, setAirlineFilter)}");
    expect(app).toContain("onClick={() => toggle(bucketFilter, b.id, setBucketFilter)}");
  });
});
