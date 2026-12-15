import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 69: vỏ màn trạng thái mobile <=767px. Source
 *  assertions cùng phong cách các slice trước; QA đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 69"));

describe("#170 slice 69 state screen mobile", () => {
  it("ba màn trạng thái giữ nguyên markup + aria", () => {
    expect(app).toContain('className="card state-screen" role="alert"');
    expect(app).toContain('className="card state-screen" role="status" aria-live="polite"');
    expect(app).toContain("<h1>Không tìm thấy trang</h1>");
    expect(app).toContain("<h1>Thiếu mã đơn</h1>");
  });

  it("chỉ mobile <=767px, không cắt nội dung dài", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).toContain("overflow-wrap: anywhere; min-width: 0;");
  });

  it("vỏ màn trạng thái bo 20 padding 18 cùng hệ thẻ lân cận", () => {
    expect(slice).toContain("main .card.state-screen {");
    expect(slice).toContain("border-radius: 20px; padding: 18px;");
    expect(slice).toContain("background: var(--surface);");
    expect(slice).toContain("box-shadow: var(--shadow-card);");
  });

  it("tiêu đề 23px màu token, đoạn mô tả inset bo 14", () => {
    expect(slice).toContain("main .card.state-screen h1 {");
    expect(slice).toContain("font-size: 23px; line-height: 1.3;");
    expect(slice).toContain("color: var(--primary);");
    expect(slice).toContain("main .card.state-screen p {");
    expect(slice).toContain("background: var(--bg); border: 1px solid var(--border);");
    expect(slice).toContain("border-radius: 14px; padding: 12px 14px;");
    expect(slice).toContain("font-variant-numeric: tabular-nums;");
  });

  it("không màu cứng, không đụng biểu tượng/thao tác quay lại", () => {
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
    expect(slice).not.toContain(".state-icon");
    expect(slice).not.toContain("button");
  });
});
