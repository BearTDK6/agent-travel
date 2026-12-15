import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 49: alert mobile <=767px. Source assertions cùng
 *  phong cách các slice trước; QA độc lập đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 49"));

describe("#170 slice 49 alert mobile", () => {
  it("giữ markup alert, role và handler thử lại cũ", () => {
    expect(app).toContain('<p className="alert warn" role="alert">{sessionError}');
    expect(app).toContain('onClick={() => void loadSession()}');
    expect(app).toContain('<p className="alert error" role="alert">{submitError}</p>');
    expect(app).toContain('className={view.matched ? "alert" : "alert warn"} role="status"');
  });

  it("chỉ mobile <=767px, alert bo 16 padding 16 chữ 15/1.6", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain("border-radius: 16px; padding: 16px;");
    expect(slice).toContain("font-size: 15px; line-height: 1.6;");
    expect(slice).toContain("overflow-wrap: anywhere;");
  });

  it("viền trái 5px phân biệt info/warn/error bằng token", () => {
    expect(slice).toContain("background: var(--info-bg); color: var(--info-text);");
    expect(slice).toContain("border-left: 5px solid var(--info);");
    expect(slice).toContain("border-left: 5px solid var(--danger);");
    expect(slice).toContain("border-left: 5px solid var(--warning);");
  });

  it("strong 800, danh sách thoáng, link đậm offset", () => {
    expect(slice).toContain("main .alert strong { font-weight: 800; }");
    expect(slice).toContain("main .alert ul { margin: 8px 0 0; padding-left: 20px; }");
    expect(slice).toContain("main .alert li + li { margin-top: 4px; }");
    expect(slice).toContain("font-weight: 700; text-underline-offset: 3px;");
  });

  it("nút 56 bo 14, focus 3px primary, reduced-motion, không màu cứng", () => {
    expect(slice).toContain("min-height: 56px; border-radius: 14px;");
    expect(slice).toContain("margin-top: 12px; font-size: 16px;");
    expect(slice).toContain("outline: 3px solid var(--primary); outline-offset: 2px;");
    expect(slice).toContain("@media (max-width: 767px) and (prefers-reduced-motion: reduce)");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
  });
});
