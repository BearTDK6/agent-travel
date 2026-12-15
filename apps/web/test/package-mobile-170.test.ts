import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 15: thẻ gói cước + bảng so sánh gói mobile app-like.
 *  Source assertions (suite không có browser), cùng phong cách các
 *  slice trước; đo layout thật do QA độc lập kiểm chứng viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 15"));

describe("#170 slice 15 fare package cards + comparison mobile", () => {
  it("thẻ gói radius 16, tên 17px, badge hạng pill không cắt", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain("border-radius: 16px; padding: 16px; gap: var(--space-3);");
    expect(slice).toContain(".package-info > strong { font-size: 17px;");
    expect(slice).toContain("border-radius: var(--radius-pill);");
    expect(app).toContain('className="package-info"');
    expect(app).toContain('className="package"');
  });

  it("giá tổng 24px nowrap, CTA chọn gói full-width >=52px hàng riêng", () => {
    expect(slice).toContain("font-size: 24px; white-space: nowrap; overflow-wrap: normal;");
    expect(slice).toContain("flex: 1 1 100%; width: 100%; min-height: 52px; margin-left: 0;");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(app).toContain('className="package-price"');
    expect(app).toContain('"Chọn gói này"');
  });

  it("nút so sánh gói + xem thêm chuyến >=52px full-width", () => {
    expect(slice).toContain(".compare-toggle { width: 100%; min-height: 52px;");
    expect(slice).toContain(".show-more { min-height: 52px; font-size: 16px; }");
    expect(app).toContain("btn ghost compare-toggle");
    expect(app).toContain("btn ghost show-more");
  });

  it("bảng so sánh cuộn trong khung bo góc, cột tiêu chí sticky", () => {
    expect(slice).toContain("border-radius: 16px;");
    expect(slice).toContain(".compare-table thead th:first-child,");
    expect(slice).toContain("position: sticky; left: 0; z-index: 1;");
    expect(slice).toContain("min-width: 112px;");
    expect(slice).toContain(".compare-table td strong { white-space: nowrap; font-size: 16px; }");
    expect(slice).toContain(".compare-table .btn { min-height: 52px; width: 100%;");
    expect(app).toContain('className="compare-table"');
  });

  it("breakdown tabular, reduced-motion tắt nhấn thẻ", () => {
    expect(slice).toContain(".package .breakdown li { font-variant-numeric: tabular-nums; }");
    expect(slice).toContain("@media (prefers-reduced-motion: reduce)");
    expect(slice).toContain(".package:active { transform: none; }");
  });
});
