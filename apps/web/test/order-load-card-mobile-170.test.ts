import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 58: thẻ tải/lỗi tải đơn hàng mobile <=767px.
 *  Source assertions cùng phong cách các slice trước; QA độc
 *  lập đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 58"));

describe("#170 slice 58 order load card mobile", () => {
  it("gắn class cho cả hai trạng thái, giữ nội dung và aria", () => {
    expect(app.match(/className="card order-load-card"/g)).toHaveLength(2);
    expect(app).toContain("Đang tải đơn hàng…");
    expect(app).toContain("Chưa tải được đơn hàng");
    expect(app).toContain('className="hold-code"');
    expect(app).toContain("Thử tải lại");
  });

  it("chỉ mobile <=767px, loại trừ alert slice 49", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(".order-load-card > p:not(.alert) {");
    expect(slice).not.toContain(".order-load-card .alert");
  });

  it("thẻ bo 20 padding 18, h2 23px", () => {
    expect(slice).toContain("border-radius: 20px; padding: 18px;");
    expect(slice).toContain("box-shadow: var(--shadow-card);");
    expect(slice).toContain("font-size: 23px; line-height: 1.3;");
  });

  it("đoạn inset bo 14 nền token, chữ 15/1.6 tabular", () => {
    expect(slice).toContain("background: var(--bg); border: 1px solid var(--border);");
    expect(slice).toContain("border-radius: 14px; padding: 12px 14px; margin: 12px 0 0;");
    expect(slice).toContain("font-size: 15px; line-height: 1.6;");
    expect(slice).toContain("font-variant-numeric: tabular-nums;");
  });

  it("mã đơn chip anywhere, không cắt, không màu cứng", () => {
    expect(slice).toContain(".order-load-card .hold-code {");
    expect(slice).toContain("display: inline-block; background: var(--surface);");
    expect(slice).toContain("overflow-wrap: anywhere");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
  });
});
