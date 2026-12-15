import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 71: vỏ thẻ tìm vé hero mobile <=767px. Source
 *  assertions cùng phong cách các slice trước; QA đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 71"));

describe("#170 slice 71 hero card mobile", () => {
  it("hero giữ nguyên markup + aria", () => {
    expect(app).toContain('className="card hero" aria-busy={p.searching}');
    expect(app).toContain("<h1>Tìm vé máy bay nội địa</h1>");
  });

  it("chỉ mobile <=767px, không cắt nội dung dài", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).toContain("overflow-wrap: anywhere; min-width: 0;");
  });

  it("vỏ hero đệm 18 cùng hệ thẻ bo 20", () => {
    expect(slice).toContain(".card.hero {");
    expect(slice).toContain("padding: 18px;");
  });

  it("dòng mô tả inset bo 14 chữ 15/1.6 tabular", () => {
    expect(slice).toContain(".card.hero > .muted {");
    expect(slice).toContain("background: var(--bg); border: 1px solid var(--border);");
    expect(slice).toContain("border-radius: 14px; padding: 12px 14px;");
    expect(slice).toContain("font-size: 15px; line-height: 1.6;");
    expect(slice).toContain("font-variant-numeric: tabular-nums;");
  });

  it("không màu cứng, không đụng điều khiển chọn chuyến", () => {
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
    expect(slice).not.toContain(".trip-type");
    expect(slice).not.toContain(".route-grid");
    expect(slice).not.toContain(".swap");
  });
});
