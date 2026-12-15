import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 68: vỏ thẻ gói cước mobile <=767px. Source
 *  assertions cùng phong cách các slice trước; QA đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 68"));

describe("#170 slice 68 package card mobile", () => {
  it("thẻ gói cước giữ nguyên markup giá + chọn gói", () => {
    expect(app).toContain('className="packages"');
    expect(app).toContain('className="package"');
    expect(app).toContain('className="package-price"');
    expect(app).toContain('"Chọn gói này"');
  });

  it("chỉ mobile <=767px, không cắt nội dung dài", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).toContain("overflow-wrap: anywhere; min-width: 0;");
  });

  it("vỏ thẻ gói bo 20 padding 18 cùng hệ thẻ lân cận", () => {
    expect(slice).toContain(".card.offer .package {");
    expect(slice).toContain("border-radius: 20px; padding: 18px;");
    expect(slice).toContain("background: var(--surface);");
    expect(slice).toContain("box-shadow: var(--shadow-card);");
  });

  it("khối giá inset bo 14 nền token, số tabular", () => {
    expect(slice).toContain(".card.offer .package-price {");
    expect(slice).toContain("background: var(--bg); border: 1px solid var(--border);");
    expect(slice).toContain("border-radius: 14px; padding: 14px;");
    expect(slice).toContain("font-variant-numeric: tabular-nums;");
  });

  it("không màu cứng, không đụng điều kiện gói/dòng giá", () => {
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
    expect(slice).not.toContain(".package-conditions");
    expect(slice).not.toContain(".direction-prices");
  });
});
