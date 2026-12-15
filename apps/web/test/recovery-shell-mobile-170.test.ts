import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 73: vỏ thẻ khôi phục lỗi mobile <=767px. Source
 *  assertions cùng phong cách các slice trước; QA đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 73"));

describe("#170 slice 73 recovery shell mobile", () => {
  it("cả hai boundary giữ nguyên markup + tiêu đề", () => {
    expect(app.match(/className="card recovery-card" role="alert"/g)).toHaveLength(2);
    expect(app).toContain("<h1>Trang gặp sự cố hiển thị</h1>");
    expect(app).toContain("<h2>Không tải được màn hình hỗ trợ nội bộ</h2>");
  });

  it("chỉ mobile <=767px, không cắt nội dung dài", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).toContain("overflow-wrap: anywhere; min-width: 0;");
  });

  it("vỏ thẻ đệm 18 + bóng cùng hệ thẻ bo 20", () => {
    expect(slice).toContain("main .card.recovery-card {");
    expect(slice).toContain("padding: 18px;");
    expect(slice).toContain("box-shadow: var(--shadow-card);");
  });

  it("đoạn mô tả inset bo 14 chữ 15/1.6 tabular", () => {
    expect(slice).toContain("main .card.recovery-card > p {");
    expect(slice).toContain("background: var(--bg); border: 1px solid var(--border);");
    expect(slice).toContain("border-radius: 14px; padding: 12px 14px;");
    expect(slice).toContain("font-size: 15px; line-height: 1.6;");
    expect(slice).toContain("font-variant-numeric: tabular-nums;");
  });

  it("không màu cứng, không đụng hàng hành động", () => {
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
    expect(slice).not.toContain(".modal-actions");
    expect(slice).not.toContain(".btn");
  });
});
