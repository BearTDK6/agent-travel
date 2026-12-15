import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 3: skeleton khi tìm chuyến. Source assertions cùng
 *  phong cách slice 1/2; đo layout thật do QA độc lập kiểm chứng. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 3"));

describe("#170 slice 3 search skeleton", () => {
  it("chỉ hiện khi searching, trạng thái rõ cho screen reader", () => {
    expect(app).toContain("{p.searching && (");
    expect(app).toContain('className="search-skeleton" role="status"');
    expect(app).toContain("aria-busy={p.searching}");
    expect(app).toContain("Đang tìm chuyến ${p.origin.code} → ${p.destination.code}…");
  });

  it("3 thẻ skeleton trang trí aria-hidden, không bịa giá/chuyến", () => {
    expect(app).toContain("{[0, 1, 2].map((i) => (");
    expect(app).toContain('<div aria-hidden="true">');
    expect(app).toContain('className="skeleton-card"');
  });

  it("pulse nhẹ, reduced-motion tắt animation, không tràn ngang", () => {
    expect(slice).toContain("@keyframes skeleton-pulse");
    expect(slice).toContain("animation: skeleton-pulse 1.2s ease-in-out infinite;");
    expect(slice).toContain("@media (prefers-reduced-motion: reduce)");
    expect(slice).toContain(".skeleton-bar { animation: none; }");
    expect(slice).toContain("max-width: 100%;");
  });

  it("CTA giữ nguyên disabled + chữ đang tìm, không đổi handler", () => {
    expect(app).toContain('disabled={p.searching} onClick={p.onSearch}');
    expect(app).toContain('"Đang tìm chuyến…"');
  });
});
