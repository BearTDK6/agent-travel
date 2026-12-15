import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 34: trạng thái đã tick cho thẻ đồng ý (.terms)
 *  mobile <=767px. Source assertions cùng phong cách các slice
 *  trước; QA độc lập đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 34"));

describe("#170 slice 34 thẻ đồng ý mobile", () => {
  it("giữ nguyên markup/handler/disabled của cả hai thẻ đồng ý", () => {
    expect(app.split('className="terms"').length - 1).toBe(2);
    expect(app).toContain('id="terms-accepted" type="checkbox" disabled={quoteExpired}');
    expect(app).toContain("checked={acceptedForQuote === currentQuoteKey}");
    expect(app).toContain('id="names-confirmed" type="checkbox" checked={namesConfirmed}');
    expect(app).toContain("setNamesConfirmed(e.target.checked)");
  });

  it("chỉ mobile <=767px, vùng chạm >=56px, checkbox 26px accent primary", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain("gap: 12px; min-height: 56px;");
    expect(slice).toContain(".checkout-grid .terms input {");
    expect(slice).toContain("width: 26px; height: 26px; min-height: 26px;");
    expect(slice).toContain("accent-color: var(--primary);");
    expect(slice).toContain("touch-action: manipulation;");
  });

  it("tick rồi viền + nền tint primary, không xô layout", () => {
    expect(slice).toContain(".checkout-grid .terms:has(input:checked) {");
    expect(slice).toContain("border-color: var(--primary);");
    expect(slice).toContain(
      "background: color-mix(in srgb, var(--primary) 8%, var(--surface));",
    );
    expect(slice).toContain("box-shadow: inset 0 0 0 1px var(--primary);");
    expect(slice).not.toContain("border-width");
  });

  it("focus-visible rõ cho bàn phím, disabled mờ + con trỏ cấm", () => {
    expect(slice).toContain(".checkout-grid .terms:has(input:focus-visible) {");
    expect(slice).toContain("outline: 3px solid var(--primary); outline-offset: 2px;");
    expect(slice).toContain(".checkout-grid .terms:has(input:disabled) {");
    expect(slice).toContain("opacity: .55; cursor: not-allowed;");
    expect(slice).toContain(".checkout-grid .terms input:disabled { cursor: not-allowed; }");
  });

  it("transition nhẹ, reduced-motion tắt, không hard-code màu/cắt chữ", () => {
    expect(slice).toContain("transition: border-color .15s ease");
    expect(slice).toContain(
      "@media (max-width: 767px) and (prefers-reduced-motion: reduce)",
    );
    expect(slice).toContain(".checkout-grid .terms { transition: none; }");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
  });
});
