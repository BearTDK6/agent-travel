import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 77: vỏ hộp thanh toán mobile <=767px.
 *  Source assertions cùng phong cách các slice trước; QA đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 77"));

describe("#170 slice 77 payment shell mobile", () => {
  it("giữ nguyên markup bốn hộp thanh toán + tiêu đề", () => {
    expect(app.match(/className="payment-box"/g)).toHaveLength(2);
    expect(app).toContain('className="payment-box confirmation-box"');
    expect(app).toContain('className="payment-box retrieve-comparison"');
    expect(app).toContain("<h3>Thanh toán</h3>");
    expect(app).toContain("<h3>Thanh toán (chỉ xem)</h3>");
  });

  it("chỉ mobile <=767px, không cắt nội dung dài", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).toContain("overflow-wrap: anywhere;");
    expect(slice).toContain("min-width: 0;");
  });

  it("vỏ hộp bo 20 đệm 18 kèm bóng thẻ, thắng rule cũ trong thẻ đơn", () => {
    expect(slice).toContain(".card.order .payment-box.retrieve-comparison,");
    expect(slice).toContain(".card.order .payment-box,");
    expect(slice).toContain(".payment-box {");
    expect(slice).toContain("border-radius: 20px; padding: 18px;");
    expect(slice).toContain("box-shadow: var(--shadow-card);");
  });

  it("tiêu đề trực tiếp 20px màu token chính", () => {
    expect(slice).toContain(".payment-box > h3 {");
    expect(slice).toContain("font-size: 20px; line-height: 1.3;");
    expect(slice).toContain("color: var(--primary); margin-bottom: 10px;");
  });

  it("không màu cứng, không đụng điều khiển bên trong", () => {
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
    expect(slice).not.toContain(".btn");
    expect(slice).not.toContain("min-height");
  });
});
