import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 63: vỏ thẻ danh sách/chi tiết ca hỗ trợ mobile
 *  <=767px. Source assertions cùng phong cách các slice trước;
 *  QA độc lập đo viewport. */
const screen = readFileSync(new URL("../src/SupportScreen.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 63"), css.indexOf("#170 slice 75"));

describe("#170 slice 63 support cards mobile", () => {
  it("gắn class định danh hai thẻ, giữ nội dung hỗ trợ", () => {
    expect(screen.match(/className="card support-list-card"/g)).toHaveLength(1);
    expect(screen.match(/className="card support-detail-card"/g)).toHaveLength(1);
    expect(screen).toContain("Danh sách ca");
    expect(screen).toContain("Chi tiết ca");
    expect(screen).toContain("Không có ca nào khớp bộ lọc");
  });

  it("chỉ mobile <=767px, hai thẻ trong lưới hỗ trợ", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(".support-grid > .support-list-card,");
    expect(slice).toContain(".support-grid > .support-detail-card {");
    expect(slice).not.toContain("text-overflow: ellipsis");
  });

  it("thẻ bo 20 padding 18, h3 20px primary token", () => {
    expect(slice).toContain("border-radius: 20px; padding: 18px;");
    expect(slice).toContain("box-shadow: var(--shadow-card);");
    expect(slice).toContain(".support-list-card > h3,");
    expect(slice).toContain(".support-detail-card > h3 {");
    expect(slice).toContain("font-size: 20px; line-height: 1.3;");
    expect(slice).toContain("color: var(--primary);");
  });

  it("đoạn muted inset chữ 15/1.6 tabular, không cắt nội dung dài", () => {
    expect(slice).toContain(".support-list-card > p.muted,");
    expect(slice).toContain(".support-detail-card > p.muted {");
    expect(slice).toContain("background: var(--bg); border: 1px solid var(--border);");
    expect(slice).toContain("border-radius: 14px; padding: 12px 14px; margin: 12px 0 0;");
    expect(slice).toContain("font-size: 15px; line-height: 1.6;");
    expect(slice).toContain("font-variant-numeric: tabular-nums;");
    expect(slice).toContain("overflow-wrap: anywhere");
  });

  it("không màu cứng, không đụng hàng ca/chi tiết bên trong", () => {
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
    expect(slice).not.toContain(".support-case");
    expect(slice).not.toContain(".order-facts");
    expect(slice).not.toContain(".support-filters");
  });
});
