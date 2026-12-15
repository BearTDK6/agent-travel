import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 40: banner trạng thái đơn mobile <=767px.
 *  Source assertions cùng phong cách các slice trước;
 *  QA độc lập đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 40"));

describe("#170 slice 40 banner trạng thái đơn mobile", () => {
  it("giữ nguyên markup ba biến thể banner và cảnh báo an toàn", () => {
    expect(app).toContain('<div className="status-banner success">');
    expect(app).toContain('<div className="status-banner warn">');
    expect(app).toContain('<div className="status-banner info">');
    expect(app).toContain("Đã giữ chỗ thành công");
    expect(app).toContain("vui lòng không đặt lại và chưa thanh toán");
    expect(app).toContain('className="hold-code"');
  });

  it("chỉ mobile <=767px, banner bo 20 bóng thẻ h2 23px", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(".card.order .status-banner {");
    expect(slice).toContain("border-radius: 20px; padding: 18px;");
    expect(slice).toContain("box-shadow: var(--shadow-card);");
    expect(slice).toContain(".card.order .status-banner h2 {");
    expect(slice).toContain("font-size: 23px; line-height: 1.3;");
  });

  it("viền trái nhấn 5px theo token từng biến thể", () => {
    expect(slice).toContain(
      ".card.order .status-banner.success { border-left: 5px solid var(--success); }",
    );
    expect(slice).toContain(
      ".card.order .status-banner.info { border-left: 5px solid var(--info); }",
    );
    expect(slice).toContain("border-left: 5px solid var(--warning);");
    expect(slice).toContain("color: var(--warning-text);");
  });

  it("đoạn văn 15/1.6 tabular, mã thành chip nền surface bo 10", () => {
    expect(slice).toContain(".card.order .status-banner p {");
    expect(slice).toContain("font-size: 15px; line-height: 1.6; margin: 8px 0 0;");
    expect(slice).toContain("font-variant-numeric: tabular-nums;");
    expect(slice).toContain(".card.order .status-banner .hold-code {");
    expect(slice).toContain("background: var(--surface); border: 1px solid var(--border);");
    expect(slice).toContain("border-radius: 10px; padding: 2px 12px;");
    expect(slice).toContain("font-size: 20px; letter-spacing: 1.5px;");
  });

  it("không ellipsis/màu cứng trong slice, mã dài xuống dòng anywhere", () => {
    expect(slice).toContain("overflow-wrap: anywhere;");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
  });
});
