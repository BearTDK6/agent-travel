import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 70: vỏ skeleton tìm chuyến mobile <=767px. Source
 *  assertions cùng phong cách các slice trước; QA đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 70"));

describe("#170 slice 70 skeleton card mobile", () => {
  it("skeleton giữ nguyên markup + aria", () => {
    expect(app).toContain('className="search-skeleton" role="status"');
    expect(app).toContain('className="skeleton-card" key={i}');
    expect(app).toContain('className="skeleton-bar w80"');
  });

  it("chỉ mobile <=767px, không cắt nội dung dài", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).toContain("overflow-wrap: anywhere; min-width: 0;");
  });

  it("thẻ giả lập bo 20 padding 18 cùng hệ thẻ chuyến bay", () => {
    expect(slice).toContain(".search-skeleton .skeleton-card {");
    expect(slice).toContain("border-radius: 20px; padding: 18px;");
    expect(slice).toContain("margin-bottom: 16px; gap: 14px;");
    expect(slice).toContain("background: var(--surface);");
    expect(slice).toContain("box-shadow: var(--shadow-card);");
  });

  it("dòng trạng thái inset bo 14 chữ 15/1.6 tabular", () => {
    expect(slice).toContain(".search-skeleton > p {");
    expect(slice).toContain("background: var(--surface); border: 1px solid var(--border);");
    expect(slice).toContain("border-radius: 14px; padding: 12px 14px;");
    expect(slice).toContain("font-size: 15px; line-height: 1.6;");
    expect(slice).toContain("font-variant-numeric: tabular-nums;");
  });

  it("không màu cứng, không đụng hiệu ứng quét sáng", () => {
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
    expect(slice).not.toContain(".skeleton-bar");
    expect(slice).not.toContain("animation");
  });
});
