import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 42: thẻ khôi phục lỗi mobile <=767px.
 *  Source assertions cùng phong cách các slice trước;
 *  QA độc lập đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 42"));

describe("#170 slice 42 thẻ khôi phục lỗi mobile", () => {
  it("cả hai boundary có class recovery-card, giữ handler cũ", () => {
    expect(app.match(/className="card recovery-card" role="alert"/g)).toHaveLength(2);
    expect(app).toContain("<h1>Trang gặp sự cố hiển thị</h1>");
    expect(app).toContain("<h2>Không tải được màn hình hỗ trợ nội bộ</h2>");
    expect(app.match(/window\.location\.reload\(\)/g)).toHaveLength(2);
    expect(app).toContain("onClick={this.props.onExit}>Về tìm chuyến</button>");
  });

  it("chỉ mobile <=767px, thẻ bo 20 viền trái danger", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain("main .card.recovery-card {");
    expect(slice).toContain("border-radius: 20px; padding: 20px 18px;");
    expect(slice).toContain("border-left: 5px solid var(--danger);");
  });

  it("h1/h2 23px danger, đoạn văn 15/1.6", () => {
    expect(slice).toContain(".recovery-card h1, .recovery-card h2 {");
    expect(slice).toContain("font-size: 23px; line-height: 1.3; color: var(--danger);");
    expect(slice).toContain(".recovery-card p {");
    expect(slice).toContain("font-size: 15px; line-height: 1.6;");
  });

  it("nút xếp dọc full-width >=56 bo 14", () => {
    expect(slice).toContain(".recovery-card .modal-actions {");
    expect(slice).toContain("flex-direction: column; gap: 10px;");
    expect(slice).toContain("main .card.recovery-card .btn {");
    expect(slice).toContain("width: 100%; min-height: 56px; border-radius: 14px;");
    expect(slice).toContain("main .card.recovery-card .modal-actions .btn { margin-top: 0; }");
  });

  it("không ellipsis/màu cứng trong slice, nội dung dài anywhere", () => {
    expect(slice).toContain("overflow-wrap: anywhere;");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
  });
});
