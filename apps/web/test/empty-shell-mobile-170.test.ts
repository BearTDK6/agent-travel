import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 74: vỏ thẻ trạng thái rỗng kết quả mobile <=767px.
 *  Source assertions cùng phong cách các slice trước; QA đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 74"));

describe("#170 slice 74 empty shell mobile", () => {
  it("hai trạng thái rỗng giữ nguyên markup + handler xóa lọc", () => {
    expect(app.match(/className="card empty-state"/g)).toHaveLength(2);
    expect(app).toContain('emptyState === "no-offers"');
    expect(app).toContain('emptyState === "no-match"');
    expect(app).toContain("onClick={clearFilters}>Xóa bộ lọc, xem tất cả</button>");
  });

  it("chỉ mobile <=767px, không cắt nội dung dài", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).toContain("overflow-wrap: anywhere; min-width: 0;");
  });

  it("vỏ thẻ đệm 24/18 cùng hệ thẻ bo 20", () => {
    expect(slice).toContain("main .card.empty-state {");
    expect(slice).toContain("padding: 24px 18px;");
  });

  it("đoạn mô tả inset bo 14 chữ 15/1.6 tabular", () => {
    expect(slice).toContain("main .card.empty-state > p {");
    expect(slice).toContain("background: var(--bg); border: 1px solid var(--border);");
    expect(slice).toContain("border-radius: 14px; padding: 12px 14px;");
    expect(slice).toContain("font-size: 15px; line-height: 1.6;");
    expect(slice).toContain("font-variant-numeric: tabular-nums;");
  });

  it("không màu cứng, không đụng thao tác xóa lọc", () => {
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
    expect(slice).not.toContain(".btn");
    expect(slice).not.toContain("min-height");
  });
});
