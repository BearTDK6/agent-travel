import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 7: chọn điểm đi/đến thành bottom-sheet ở mobile.
 *  Source assertions (suite không có browser), cùng phong cách các
 *  slice trước; đo layout thật do QA độc lập kiểm chứng viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 7"));

describe("#170 slice 7 airport bottom-sheet", () => {
  it("backdrop chỉ render khi mở, chạm để đóng, desktop ẩn hẳn", () => {
    expect(app).toContain('className="airport-backdrop"');
    expect(app).toContain("onClick={() => close(true)}");
    expect(slice).toContain(".airport-backdrop, .airport-sheet-head, .airport-sheet-search,");
    expect(slice).toContain(".airport-sheet-empty { display: none; }");
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain("position: fixed; inset: 0; z-index: 25;");
  });

  it("sheet cố định đáy, bo góc trên, cuộn trong 85dvh, safe-area, tay nắm", () => {
    expect(slice).toContain(".airport-sheet {");
    expect(slice).toContain("position: fixed; left: 0; right: 0; bottom: 0; z-index: 30;");
    expect(slice).toContain("max-height: 85dvh; overflow-y: auto;");
    expect(slice).toContain("border-radius: 20px 20px 0 0;");
    expect(slice).toContain("env(safe-area-inset-bottom)");
    expect(slice).toContain(".airport-sheet::before {");
    expect(slice).toContain("animation: airport-sheet-up .18s ease-out;");
    expect(slice).toContain("@media (prefers-reduced-motion: reduce)");
    expect(slice).toContain(".airport-sheet { animation: none; }");
  });

  it("header theo label + nút đóng >=44px, hàng sân bay >=52px", () => {
    expect(app).toContain('className="airport-sheet-head"');
    expect(app).toContain("<strong>{props.label}</strong>");
    expect(app).toContain('className="airport-sheet-close"');
    expect(slice).toContain("width: var(--touch-target); height: var(--touch-target);");
    expect(slice).toContain(".airport-sheet .dropdown button {");
    expect(slice).toContain("min-height: 52px;");
    // Thành phố + mã + tên sân bay trong mỗi hàng.
    expect(app).toContain("<strong>{a.city}</strong>");
    expect(app).toContain('<span className="code">{a.code}</span>');
    expect(app).toContain("<small>{a.name}</small>");
  });

  it("ô tìm trong sheet dùng chung query/keyboard, khóa cuộn nền mobile", () => {
    expect(app).toContain('className="airport-sheet-search"');
    expect(app).toContain("ref={sheetSearchRef}");
    expect(app).toContain('window.matchMedia("(max-width: 767px)")');
    expect(app).toContain('document.body.style.overflow = "hidden"');
    expect(app).toContain("sheetSearchRef.current?.focus({ preventScroll: true })");
    expect(slice).toContain(".airport-sheet-search { display: block; flex: none; }");
  });

  it("combobox/keyboard/API giữ nguyên; Esc đóng không đổi, trả focus không mở lại", () => {
    expect(app).toContain('role="combobox"');
    expect(app).toContain('role="listbox"');
    expect(app).toContain("aria-activedescendant");
    expect(app).toContain('e.key === "ArrowDown" || e.key === "ArrowUp"');
    expect(app).toContain('e.key === "Enter" && open && activeIdx >= 0');
    expect(app).toContain('e.key === "Escape" && open');
    expect(app).toContain("api.airports(text)");
    expect(app).toContain("FALLBACK_AIRPORTS.filter");
    expect(app).toContain("suppressFocusOpen.current = true;");
    expect(app).toContain("Không tìm thấy sân bay phù hợp.");
    // QA #178: query có text mà API trả rỗng phải xóa danh sách cũ để
    // hiện thông báo trống; query rỗng + API rỗng mới giữ fallback.
    expect(app).toContain("if (list.length || text.trim()) setOptions(list);");
    // Chạm lại ô đang giữ focus sau khi đóng sheet phải mở lại.
    expect(app).toContain("if (!open) { setQuery(\"\"); setOpen(true);");
  });

  it("nút +/- hành khách và swap đạt touch target 44px", () => {
    expect(css).toContain(".counter-btns button {\n  width: var(--touch-target); height: var(--touch-target);");
    expect(css).toContain(".swap {\n  width: var(--touch-target); height: var(--touch-target);");
  });
});
