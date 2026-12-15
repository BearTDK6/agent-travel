import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 27: hàng đếm hành khách trong bottom-sheet mobile.
 *  Source assertions cùng phong cách các slice trước; QA độc lập đo
 *  viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 27"));

describe("#170 slice 27 counter mobile", () => {
  it("giữ nguyên markup + aria của Counter", () => {
    expect(app).toContain('<div className="counter">');
    expect(app).toContain('aria-label={`Giảm ${props.label}`}');
    expect(app).toContain('aria-label={`Tăng ${props.label}`}');
    expect(app).toContain('<span aria-live="polite">{props.value}</span>');
    expect(app).toContain(
      'className={paxOpen ? "passengers pax-open" : "passengers"}',
    );
  });

  it("chỉ áp dụng trong sheet đang mở ở <=767px, hàng >=64px", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(".passengers.pax-open .counter {");
    expect(slice).toContain("min-height: 64px; padding: 10px 0; gap: 12px;");
    // QA #198: gợi ý dài không đẩy cụm nút xuống hàng mới ở 360/390.
    expect(slice).toContain("flex-wrap: nowrap;");
    expect(slice).toContain("flex: 1 1 auto; min-width: 0;");
    expect(slice).not.toMatch(/^\s*\.counter \{/m);
  });

  it("nhãn 16px/700, gợi ý 14px, không cắt chữ dài", () => {
    expect(slice).toContain("font-size: 16px; font-weight: 700; line-height: 1.35;");
    expect(slice).toContain("margin-top: 2px; font-size: 14px; line-height: 1.45;");
    expect(slice).toContain("overflow-wrap: anywhere;");
  });

  it("nút +/− 48px, số 20px tabular, disabled/active rõ", () => {
    expect(slice).toContain("width: 48px; height: 48px; font-size: 22px;");
    expect(slice).toContain("min-width: 32px; font-size: 20px; font-weight: 800;");
    expect(slice).toContain("font-variant-numeric: tabular-nums;");
    expect(slice).toContain(
      ".passengers.pax-open .counter-btns button:active:not(:disabled) {",
    );
    expect(slice).toContain("transform: scale(.94); background: var(--bg);");
    expect(slice).toContain("opacity: .35; border-color: var(--border);");
  });

  it("reduced-motion tắt transition + scale", () => {
    expect(slice).toContain(
      "@media (max-width: 767px) and (prefers-reduced-motion: reduce)",
    );
    expect(slice).toContain(
      ".passengers.pax-open .counter-btns button { transition: none; }",
    );
  });
});
