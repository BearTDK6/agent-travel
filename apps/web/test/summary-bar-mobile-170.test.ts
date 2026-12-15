import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 65: thanh tóm tắt mobile <=767px. Source assertions
 *  cùng phong cách các slice trước; QA độc lập đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const support = readFileSync(new URL("../src/SupportScreen.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 65"));

describe("#170 slice 65 summary bar mobile", () => {
  it("hai thanh tóm tắt giữ nguyên markup kết quả + hỗ trợ", () => {
    expect(app.match(/className="card summary-bar"/g)).toHaveLength(1);
    expect(support.match(/className="card summary-bar"/g)).toHaveLength(1);
    expect(support).toContain("Bàn hỗ trợ nội bộ");
  });

  it("chỉ mobile <=767px, không cắt nội dung dài", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).not.toContain("text-overflow: ellipsis");
  });

  it("vỏ thanh bo 20 padding 18 cùng hệ thẻ lân cận", () => {
    expect(slice).toContain("main .card.summary-bar {");
    expect(slice).toContain("border-radius: 20px; padding: 18px;");
    expect(slice).toContain("box-shadow: var(--shadow-card);");
  });

  it("tiêu đề 20px màu token, dòng phụ inset 15/1.6 tabular", () => {
    expect(slice).toContain(".card.summary-bar > div > strong {");
    expect(slice).toContain("font-size: 20px; line-height: 1.3;");
    expect(slice).toContain("color: var(--primary); overflow-wrap: anywhere;");
    expect(slice).toContain(".card.summary-bar > div > small {");
    expect(slice).toContain("background: var(--bg); border: 1px solid var(--border);");
    expect(slice).toContain("border-radius: 14px; padding: 12px 14px; margin-top: 10px;");
    expect(slice).toContain("font-size: 15px; line-height: 1.6;");
    expect(slice).toContain("font-variant-numeric: tabular-nums;");
  });

  it("không màu cứng trong slice", () => {
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
  });
});
