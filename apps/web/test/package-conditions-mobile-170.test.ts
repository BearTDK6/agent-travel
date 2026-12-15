import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 53: điều kiện gói cước trong thẻ gói mobile
 *  <=767px. Source assertions cùng phong cách các slice trước;
 *  QA độc lập đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 53"), css.indexOf("#170 slice 54"));

describe("#170 slice 53 package conditions mobile", () => {
  it("gắn class cho danh sách điều kiện, giữ nội dung hành lý/hoàn/đổi", () => {
    expect(app).toContain('<ul className="package-conditions">');
    expect(app).toContain("Xách tay {pkg.cabinBaggageKg}kg");
    expect(app).toContain("Hoàn vé được");
    expect(app).toContain("pkg.conditions.description");
  });

  it("chỉ mobile <=767px, lưới một cột gap 8 không bullet", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(".package .package-conditions {");
    expect(slice).toContain("list-style: none; margin: 12px 0 0; padding: 0;");
    expect(slice).toContain("display: grid; gap: 8px;");
  });

  it("mỗi điều kiện hàng inset bo 14 viền trái primary", () => {
    expect(slice).toContain(".package .package-conditions li {");
    expect(slice).toContain("background: var(--bg); border: 1px solid var(--border);");
    expect(slice).toContain("border-left: 5px solid var(--primary);");
    expect(slice).toContain("border-radius: 14px; padding: 10px 14px; margin-bottom: 0;");
  });

  it("chữ 15/1.6 tabular cho số kg, mô tả dài không cắt", () => {
    expect(slice).toContain("font-size: 15px; line-height: 1.6;");
    expect(slice).toContain("font-variant-numeric: tabular-nums;");
    expect(slice).toContain("overflow-wrap: anywhere; min-width: 0;");
    expect(slice).not.toContain("text-overflow: ellipsis");
  });

  it("không màu cứng, không đụng breakdown giá hay CTA chọn gói", () => {
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
    expect(slice).not.toContain(".breakdown");
    expect(slice).not.toContain(".package-price");
    expect(app).toContain('"Chọn gói này"');
  });
});
