import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 76: vỏ khối so sánh gói cước mobile <=767px.
 *  Source assertions cùng phong cách các slice trước; QA đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 76"));

describe("#170 slice 76 compare shell mobile", () => {
  it("giữ nguyên markup khối so sánh + bảng + ghi chú giá", () => {
    expect(app.match(/className="compare"/g)).toHaveLength(2);
    expect(app).toContain('className="compare-table"');
    expect(app).toContain('className="compare-table price-table"');
    expect(app).toContain("So sánh các gói cước của chuyến");
    expect(app).toContain('<p className="muted">Giá khứ hồi gồm tiền vé hai chiều');
  });

  it("chỉ mobile <=767px, không cắt nội dung dài", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).toContain("overflow-wrap: anywhere;");
    expect(slice).toContain("min-width: 0;");
  });

  it("vỏ khối bo 20 đệm 14 kèm bóng thẻ", () => {
    expect(slice).toContain(".compare {");
    expect(slice).toContain("border-radius: 20px; padding: 14px;");
    expect(slice).toContain("box-shadow: var(--shadow-card);");
  });

  it("tiêu đề bảng 16px màu token, ghi chú inset bo 14", () => {
    expect(slice).toContain(".compare-table caption {");
    expect(slice).toContain("font-size: 16px; line-height: 1.45;");
    expect(slice).toContain("color: var(--primary);");
    expect(slice).toContain(".compare > .muted {");
    expect(slice).toContain("background: var(--bg); border: 1px solid var(--border);");
    expect(slice).toContain("border-radius: 14px; padding: 12px 14px; margin: 14px 0 0;");
    expect(slice).toContain("font-size: 15px; line-height: 1.6;");
    expect(slice).toContain("font-variant-numeric: tabular-nums;");
  });

  it("không màu cứng, không đụng điều khiển bên trong", () => {
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
    expect(slice).not.toContain(".btn");
    expect(slice).not.toContain("min-height");
  });
});
