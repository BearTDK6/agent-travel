import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 55: breakdown giá + fee-line trong thẻ tóm tắt
 *  review mobile <=767px. Source assertions cùng phong cách các
 *  slice trước; QA độc lập đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 55"), css.indexOf("#170 slice 56"));

describe("#170 slice 55 summary breakdown mobile", () => {
  it("giữ nội dung dòng giá theo loại khách, phí và tổng tiền", () => {
    expect(app).toContain('<aside className="card summary-card">');
    expect(app).toContain("PASSENGER_LABEL[line.passengerType]");
    expect(app).toContain('className="fee-line"');
    expect(app).toContain('className="total-line"');
  });

  it("chỉ mobile <=767px, lưới một cột gap 8 không bullet", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(".summary-card .breakdown:not(.direction-prices) {");
    expect(slice).toContain("list-style: none; margin: 12px 0 0; padding: 0;");
    expect(slice).toContain("display: grid; gap: 8px;");
  });

  it("mỗi dòng giá hàng inset bo 14 nền token", () => {
    expect(slice).toContain(".summary-card .breakdown:not(.direction-prices) li {");
    expect(slice).toContain("background: var(--bg); border: 1px solid var(--border);");
    expect(slice).toContain("border-radius: 14px; padding: 10px 14px; margin-bottom: 0;");
  });

  it("fee-line ghi chú inset cùng hệ, chữ 15/1.6 tabular không cắt", () => {
    expect(slice).toContain(".summary-card .fee-line {");
    expect(slice).toContain("border-radius: 14px; padding: 10px 14px; margin: 12px 0 0;");
    expect(slice).toContain("font-size: 15px; line-height: 1.6;");
    expect(slice).toContain("font-variant-numeric: tabular-nums;");
    expect(slice).toContain("overflow-wrap: anywhere");
    expect(slice).not.toContain("text-overflow: ellipsis");
  });

  it("không màu cứng, không đụng direction-prices/total/CTA", () => {
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
    expect(slice).not.toContain(".total-line");
    expect(slice).not.toContain(".btn");
    expect(slice).not.toContain(".package");
  });
});
