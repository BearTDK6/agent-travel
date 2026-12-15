import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 19: màn Rà soát cuối + thẻ tóm tắt/đồng ý mobile.
 *  Source assertions cùng phong cách các slice trước; QA độc lập đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 19"));

describe("#170 slice 19 review/summary mobile", () => {
  it("thẻ tóm tắt bo 16px, tổng tiền 26px nowrap tabular", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(".summary-card { border-radius: 16px; padding: 16px; }");
    expect(slice).toContain("font-size: 26px; white-space: nowrap; font-variant-numeric: tabular-nums;");
    expect(app).toContain('className="card summary-card"');
    expect(app).toContain('className="total-line"');
  });

  it("bảng tổng theo hành khách chữ 15px, ô thoáng, caption 16px", () => {
    expect(slice).toContain(".price-table { font-size: 15px; }");
    expect(slice).toContain(".price-table caption { font-size: 16px; }");
    expect(slice).toContain(".price-table th, .price-table td { padding: 10px 8px; }");
    expect(slice).toContain(".price-table tbody th { white-space: normal; overflow-wrap: anywhere; }");
    expect(app).toContain('className="compare-table price-table"');
  });

  it("nhãn tick điều khoản dạng thẻ dễ chạm, chữ 15px", () => {
    expect(slice).toContain(".checkout-grid .terms {");
    expect(slice).toContain("border-radius: 14px;");
    expect(slice).toContain("background: var(--bg); padding: 14px;");
    expect(slice).toContain("font-size: 15px; line-height: 1.55;");
    expect(app).toContain('id="terms-accepted"');
  });

  it("link trong thẻ tóm tắt >=44px, nút chính >=56px, ghost >=52px", () => {
    expect(slice).toContain(".summary-card a {");
    expect(slice).toContain("min-height: 44px;");
    expect(slice).toContain(".summary-card .btn.big { min-height: 56px; font-size: 17px; }");
    expect(slice).toContain(".summary-card .btn.ghost { min-height: 52px; }");
  });
});
