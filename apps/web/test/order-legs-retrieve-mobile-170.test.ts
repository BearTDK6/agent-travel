import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 39: từng chiều đơn + đối chiếu Retrieve mobile
 *  <=767px. Source assertions cùng phong cách các slice trước;
 *  QA độc lập đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 39"));

describe("#170 slice 39 từng chiều đơn + Retrieve mobile", () => {
  it("giữ nguyên markup từng chiều, Retrieve và cảnh báo khóa thanh toán", () => {
    expect(app).toContain('<div className="order-legs">');
    expect(app).toContain("Từng chiều của đơn khứ hồi");
    expect(app).toContain('<div className="payment-box retrieve-comparison">');
    expect(app).toContain("Đối chiếu với hãng (Retrieve)");
    expect(app).toContain('className="hold-code"');
    expect(app).toContain("Thanh toán đang tạm khóa");
  });

  it("chỉ mobile <=767px, h3 token, thẻ từng chiều bo 16 chữ tabular", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(".order-legs > h3, .retrieve-comparison > h3 {");
    expect(slice).toContain(
      "font-size: 19px; line-height: 1.3; color: var(--primary);",
    );
    expect(slice).toContain(".order-legs li, .retrieve-comparison li {");
    expect(slice).toContain("border-radius: 16px; padding: 14px 16px;");
    expect(slice).toContain("font-size: 15px; line-height: 1.6;");
    expect(slice).toContain("font-variant-numeric: tabular-nums;");
  });

  it("nhãn chiều pill tint primary, mã giữ chỗ vừa dòng chữ", () => {
    expect(slice).toContain(".order-legs li > strong:first-child,");
    expect(slice).toContain(".retrieve-comparison li > strong:first-child {");
    expect(slice).toContain("border-radius: var(--radius-pill); padding: 2px 12px;");
    expect(slice).toContain(
      "background: color-mix(in srgb, var(--primary) 10%, var(--surface));",
    );
    expect(slice).toContain(".card.order .order-legs .hold-code,");
    expect(slice).toContain(".card.order .retrieve-comparison .hold-code {");
    expect(slice).toContain("font-size: 19px; letter-spacing: 1px;");
  });

  it("segment inset, hộp Retrieve bo 20, alert/tổng tiền đọc rõ", () => {
    expect(slice).toContain(".retrieve-comparison li li {");
    expect(slice).toContain("background: var(--bg); border: 1px solid var(--border);");
    expect(slice).toContain("border-radius: 10px; padding: 8px 10px; margin-top: 8px;");
    expect(slice).toContain(".payment-box.retrieve-comparison {");
    expect(slice).toContain("border-radius: 20px; padding: 16px;");
    expect(slice).toContain(".retrieve-comparison > p strong { white-space: nowrap; }");
    expect(slice).toContain(".order-legs > .alert {");
  });

  it("không ellipsis/màu cứng trong slice, mã dài xuống dòng anywhere", () => {
    expect(slice).toContain("overflow-wrap: anywhere;");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
  });
});
