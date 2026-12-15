import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 23: khối kịch bản demo + breakdown giá hai chiều
 *  mobile app-like. Source assertions cùng phong cách các slice
 *  trước; QA độc lập đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 23"));

describe("#170 slice 23 demo scenarios + direction prices mobile", () => {
  it("giữ nguyên demo-mode ẩn, radio kịch bản và breakdown hai chiều", () => {
    expect(app).toContain("{p.demoMode && (");
    expect(app).toContain('<fieldset className="scenarios">');
    expect(app).toContain('type="radio" name="scenario"');
    expect(app).toContain('<ul className="breakdown direction-prices">');
    expect(app).toContain("Tổng cả hai chiều:");
  });

  it("fieldset kịch bản bo 16 padding 16, legend 16px/800 trên mobile", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(".scenarios { border-radius: 16px; padding: 16px; }");
    expect(slice).toContain(".scenarios legend { padding: 0 8px; font-size: 16px; font-weight: 800; }");
  });

  it("thẻ kịch bản chạm >=56px, radio 22px màu primary, gợi ý 14px", () => {
    expect(slice).toContain("border-width: 2px; border-radius: 14px; padding: 14px 16px;");
    expect(slice).toContain("min-height: 56px; font-size: 16px; line-height: 1.45;");
    expect(slice).toContain("width: 22px; height: 22px; margin-right: 10px;");
    expect(slice).toContain("accent-color: var(--primary); vertical-align: -4px;");
    expect(slice).toContain(".scenarios .scenario small { font-size: 14px; line-height: 1.5; margin-top: 4px; }");
  });

  it("trạng thái chọn viền primary không xô layout, focus-within rõ", () => {
    expect(slice).toContain(".scenarios .scenario.active { border-color: var(--primary); }");
    expect(slice).toContain("outline: 3px solid var(--primary); outline-offset: 2px;");
  });

  it("breakdown hai chiều 15px tabular, tổng nowrap không cắt", () => {
    expect(slice).toContain(".direction-prices { font-size: 15px; line-height: 1.6; }");
    expect(slice).toContain(".direction-prices li { font-variant-numeric: tabular-nums; }");
    expect(slice).toContain(".direction-prices li strong { white-space: nowrap; }");
  });
});
