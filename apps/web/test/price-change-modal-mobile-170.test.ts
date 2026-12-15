import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 44: nội dung modal đổi giá mobile <=767px.
 *  Source assertions cùng phong cách các slice trước;
 *  QA độc lập đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 44"));

describe("#170 slice 44 nội dung modal đổi giá mobile", () => {
  it("giữ markup alertdialog và handler cũ", () => {
    expect(app).toContain('className="modal" role="alertdialog" aria-modal="true"');
    expect(app).toContain('<h2 id="pc-title">Giá vé đã thay đổi</h2>');
    expect(app).toContain("onClick={acceptPriceChange}");
  });

  it("chỉ mobile <=767px, h2 23px primary, mô tả 15/1.6", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain("font-size: 23px; line-height: 1.3; color: var(--primary);");
    expect(slice).toContain("font-size: 15px; line-height: 1.6; margin: 0 0 14px;");
  });

  it("khối giá inset nền bg bo 16, giá mới 28px tabular nowrap", () => {
    expect(slice).toContain("background: var(--bg); border-radius: 16px;");
    expect(slice).toContain("font-size: 13px; font-weight: 700; line-height: 1.45;");
    expect(slice).toContain("font-size: 28px; line-height: 1.2;");
    expect(slice).toContain("font-variant-numeric: tabular-nums; white-space: nowrap;");
    expect(slice).toContain('color: var(--primary); font-size: 20px; font-weight: 800;');
  });

  it("ghi chú phí 15px tabular, nút >=56px bo 14, focus outline", () => {
    expect(slice).toContain(".modal .muted {");
    expect(slice).toContain("min-height: 56px; border-radius: 14px;");
    expect(slice).toContain(".modal .modal-actions .btn:focus-visible {");
    expect(slice).toContain("outline: 3px solid var(--primary); outline-offset: 2px;");
  });

  it("reduced-motion tắt transition, không ellipsis/màu cứng", () => {
    expect(slice).toContain("@media (max-width: 767px) and (prefers-reduced-motion: reduce)");
    expect(slice).toContain(".modal .modal-actions .btn { transition: none; }");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
  });
});
