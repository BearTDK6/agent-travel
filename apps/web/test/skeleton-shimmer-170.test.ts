import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 29: skeleton shimmer mobile khi tìm chuyến.
 *  Source assertions cùng phong cách các slice trước; QA độc lập đo
 *  viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 29"));

describe("#170 slice 29 skeleton shimmer mobile", () => {
  it("giữ nguyên markup, aria, handler tìm chuyến", () => {
    expect(app).toContain('className="search-skeleton" role="status"');
    expect(app).toContain("aria-busy={p.searching}");
    expect(app).toContain('<div aria-hidden="true">');
    expect(app).toContain('className="skeleton-card"');
    expect(app).toContain('disabled={p.searching} onClick={p.onSearch}');
  });

  it("chỉ <=767px, thẻ bo 16px có bóng, desktop giữ pulse slice 3", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain("border-radius: 16px; padding: 16px; gap: 12px;");
    expect(slice).toContain("box-shadow: var(--shadow-card);");
    expect(css).toContain("animation: skeleton-pulse 1.2s ease-in-out infinite;");
  });

  it("bar shimmer quét sáng gradient, delay lệch nhịp từng bar", () => {
    expect(slice).toContain("background: linear-gradient(100deg, var(--border) 40%,");
    expect(slice).toContain("background-size: 200% 100%;");
    expect(slice).toContain("animation: skeleton-shimmer 1.4s linear infinite;");
    expect(slice).toContain("@keyframes skeleton-shimmer");
    expect(slice).toContain(".skeleton-bar:nth-child(2) { animation-delay: .12s; }");
    expect(slice).toContain(".skeleton-bar:nth-child(3) { animation-delay: .24s; }");
    expect(slice).toContain(".skeleton-bar.w80 { height: 26px; }");
  });

  it("chấm trạng thái primary SystemConfig, dòng chữ 16px một hàng", () => {
    expect(slice).toContain(".search-skeleton p::before {");
    expect(slice).toContain("border-radius: 50%; background: var(--primary);");
    expect(slice).toContain("animation: skeleton-dot 1.2s ease-in-out infinite;");
    expect(slice).toContain("display: flex; align-items: center; gap: 10px;");
  });

  it("reduced-motion tắt shimmer + chấm, không ellipsis", () => {
    expect(slice).toContain(
      "@media (max-width: 767px) and (prefers-reduced-motion: reduce)",
    );
    expect(slice).toContain(
      ".skeleton-bar, .search-skeleton p::before { animation: none; }",
    );
    expect(slice).not.toContain("text-overflow: ellipsis");
  });
});
