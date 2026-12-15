import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 31: trạng thái rỗng kết quả mobile app-like.
 *  Source assertions cùng phong cách các slice trước; QA độc lập đo
 *  viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 31"));

describe("#170 slice 31 trạng thái rỗng kết quả mobile", () => {
  it("giữ nguyên markup hai trạng thái rỗng và handler xóa bộ lọc", () => {
    expect(app).toContain('emptyState === "no-offers"');
    expect(app).toContain('emptyState === "no-match"');
    expect(app).toContain('className="card empty-state"');
    expect(app).toContain("onClick={clearFilters}>Xóa bộ lọc, xem tất cả</button>");
  });

  it("chỉ <=767px, desktop giữ thẻ phẳng căn giữa cũ", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(css).toContain(
      ".empty-state { text-align: center; padding: var(--space-6) var(--space-4); }",
    );
    expect(css).toContain(".empty-state p { max-width: 52ch; margin-inline: auto; }");
  });

  it("thẻ bo 20 viền dashed tint primary SystemConfig", () => {
    expect(slice).toContain("border-radius: 20px; padding: 28px 20px;");
    expect(slice).toContain("border: 1.5px dashed var(--border);");
    expect(slice).toContain(
      "border-color: color-mix(in srgb, var(--primary) 38%, var(--border));",
    );
    expect(slice).toContain("box-shadow: var(--shadow-card);");
  });

  it("icon máy bay trang trí 72px gradient tint primary→accent, alt rỗng", () => {
    expect(slice).toContain('.empty-state::before {');
    expect(slice).toContain('content: "✈" / "";');
    expect(slice).toContain("width: 72px; height: 72px;");
    expect(slice).toContain("border-radius: 50%; font-size: 32px;");
    expect(slice).toContain("color: var(--primary);");
    expect(slice).toContain(
      "color-mix(in srgb, var(--primary) 14%, var(--surface))",
    );
    expect(slice).toContain(
      "color-mix(in srgb, var(--accent) 16%, var(--surface))",
    );
  });

  it("chữ 15px/1.65 không cắt, nút 56px, reduced-motion tắt scale", () => {
    expect(slice).toContain("font-size: 15px; line-height: 1.65;");
    expect(slice).toContain("max-width: 36ch;");
    expect(slice).toContain("min-height: 56px;");
    expect(slice).toContain("border-radius: 14px; font-size: 16px;");
    expect(slice).toContain(
      "@media (max-width: 767px) and (prefers-reduced-motion: reduce)",
    );
    expect(slice).toContain(".empty-state .btn:active { transform: none; }");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
  });
});
