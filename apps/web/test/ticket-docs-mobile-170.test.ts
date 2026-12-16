import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 52: chứng từ vé từng khách trong hộp xác nhận
 *  mobile <=767px. Source assertions cùng phong cách các slice
 *  trước; QA độc lập đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 52"));

describe("#170 slice 52 ticket docs mobile", () => {
  it("gắn class cho danh sách chứng từ, giữ nội dung đã che", () => {
    expect(app).toContain('<ul className="ticket-docs">');
    // #497: heading gains "(chỉ để đối chiếu)" after a recorded refund.
    expect(app).toContain("chứng từ từng khách{docRefundNote");
    expect(app).toContain("r.documentMasked");
    expect(app).toContain("chưa có chứng từ trên hệ thống");
  });

  it("chỉ mobile <=767px, tiêu đề chiều bay 17px primary", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(".confirmation-box h4 {");
    expect(slice).toContain("font-size: 17px; line-height: 1.35; color: var(--primary);");
  });

  it("lưới một cột gap 10 không bullet", () => {
    expect(slice).toContain(".confirmation-box .ticket-docs {");
    expect(slice).toContain("list-style: none; margin: 0 0 12px; padding: 0;");
    expect(slice).toContain("display: grid; gap: 10px;");
  });

  it("mỗi chứng từ thẻ inset bo 16 viền trái primary, chữ 15/1.6 tabular", () => {
    expect(slice).toContain(".confirmation-box .ticket-docs li {");
    expect(slice).toContain("background: var(--bg); border: 1px solid var(--border);");
    expect(slice).toContain("border-left: 5px solid var(--primary);");
    expect(slice).toContain("border-radius: 16px; padding: 12px 14px;");
    expect(slice).toContain("font-size: 15px; line-height: 1.6;");
    expect(slice).toContain("font-variant-numeric: tabular-nums;");
    expect(slice).toContain("overflow-wrap: anywhere; min-width: 0;");
  });

  it("mã đã che thành chip surface bo 10, không cắt, không màu cứng", () => {
    expect(slice).toContain(".confirmation-box .ticket-docs li strong {");
    expect(slice).toContain("background: var(--surface); border: 1px solid var(--border);");
    expect(slice).toContain("border-radius: 10px; padding: 2px 10px;");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
  });
});
