import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 16: thẻ tìm vé hero mobile app-like.
 *  Source assertions (suite không có browser), cùng phong cách các
 *  slice trước; đo layout thật do QA độc lập kiểm chứng viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 16"));

describe("#170 slice 16 search hero mobile", () => {
  it("thẻ hero radius 20, dải màu từ biến SystemConfig, tiêu đề 24px", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain("border-radius: 20px; padding: 16px;");
    expect(slice).toContain("linear-gradient(90deg, var(--primary), var(--accent))");
    expect(slice).toContain(".hero h1 { font-size: 24px;");
    expect(app).toContain('className="card hero"');
  });

  it("loại vé segmented control >=48px, active nền primary chữ trắng", () => {
    expect(slice).toContain("border-radius: var(--radius-pill);");
    expect(slice).toContain("min-height: 48px; padding: 10px 12px; border: 0;");
    expect(slice).toContain("background: var(--primary); color: #fff;");
    expect(app).toContain('className="trip-type-options"');
    expect(app).toContain('name="trip-type"');
  });

  it("radio loại vé vẫn focus được, focus-within outline rõ", () => {
    expect(slice).toContain("position: absolute; inset: 0; width: 100%; height: 100%;");
    expect(slice).toContain("margin: 0; opacity: 0; cursor: pointer;");
    expect(slice).toContain(".hero .trip-type .scenario:focus-within {");
    expect(slice).toContain("outline: 3px solid var(--primary); outline-offset: 2px;");
    expect(slice).not.toContain("display: none");
  });

  it("ô điểm đi/đến + ngày >=56px chữ 16px, nút đổi chiều 48px", () => {
    expect(slice).toContain(".hero .airport > input, .hero #dep-date, .hero #ret-date {");
    expect(slice).toContain("min-height: 56px; font-size: 16px; border-radius: 14px;");
    expect(slice).toContain("width: 48px; height: 48px; border: 2px solid var(--primary);");
    expect(app).toContain('className="swap"');
  });

  it("chỉ bay thẳng thẻ chạm >=52px checkbox 24px, CTA >=56px", () => {
    expect(slice).toContain("min-height: 52px; padding: 10px 14px; gap: 10px;");
    expect(slice).toContain("width: 24px; height: 24px; min-height: 24px; flex: none;");
    expect(slice).toContain(".hero .btn.big {");
    expect(slice).toContain("min-height: 56px; padding: 14px 18px;");
    expect(app).toContain('className="direct-only"');
    expect(app).toContain('className="btn primary big"');
  });

  it("reduced-motion tắt nhấn segmented/swap", () => {
    expect(slice).toContain("@media (prefers-reduced-motion: reduce)");
    expect(slice).toContain(".hero .trip-type .scenario, .hero .swap { transition: none; }");
    expect(slice).toContain("transform: none;");
  });
});
