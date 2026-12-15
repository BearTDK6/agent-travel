import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 33: thanh tổng tiền + CTA sticky checkout app-like
 *  <=767px (mở rộng dải 641-767px slice 4 chưa phủ). Source
 *  assertions cùng phong cách các slice trước; QA độc lập đo
 *  viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 33"));

describe("#170 slice 33 thanh sticky checkout mobile", () => {
  it("giữ nguyên markup/handler/disabled, render cả form lẫn review", () => {
    expect(app).toContain('className="checkout-sticky"');
    expect(app).toContain('className="checkout-sticky-total"');
    expect(app).toContain("Tổng cho ${totalPassengers(p.counts)} khách");
    expect(app).toContain("<strong>{formatVnd(p.quote.totalPriceVnd)}</strong>");
    expect(app).toContain('disabled={submitting} onClick={goReview}');
    expect(app).toContain(
      "disabled={submitting || !consentValid || !holdSales.enabled} onClick={hold}",
    );
    expect(app.split("{stickyBar}").length - 1).toBe(2);
  });

  it("hiện <=767px gồm dải 641-767, desktop ẩn, chừa đáy + safe-area", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(css).toContain(".checkout-sticky { display: none; }");
    expect(slice).toContain("position: fixed; left: 0; right: 0; bottom: 0; z-index: 15;");
    expect(slice).toContain(
      ".checkout-grid { padding-bottom: calc(120px + env(safe-area-inset-bottom)); }",
    );
    expect(slice).toContain("env(safe-area-inset-left)");
    expect(slice).toContain("env(safe-area-inset-right)");
  });

  it("nền mờ blur bo góc trên, bóng, viền tint primary", () => {
    expect(slice).toContain("border-radius: 18px 18px 0 0;");
    expect(slice).toContain(
      "background: color-mix(in srgb, var(--surface) 92%, transparent);",
    );
    expect(slice).toContain("backdrop-filter: blur(12px);");
    expect(slice).toContain(
      "border-top-color: color-mix(in srgb, var(--primary) 20%, var(--border));",
    );
    expect(slice).toContain("box-shadow: 0 -8px 24px rgb(26 36 33 / 12%);");
  });

  it("tổng tiền lớn tabular không cắt, nhãn rõ", () => {
    expect(slice).toContain(".checkout-sticky-total {");
    expect(slice).toContain("flex: none; min-width: 0;");
    expect(slice).toContain("font-size: 13px; font-weight: 600;");
    expect(slice).toContain(
      "font-size: var(--text-2xl); font-weight: 800; line-height: 1.15;",
    );
    expect(slice).toContain("color: var(--accent-text);");
    expect(slice).toContain("font-variant-numeric: tabular-nums; white-space: nowrap;");
  });

  it("CTA >=56px bo 14 bóng tint primary, focus rõ, reduced-motion tắt scale", () => {
    expect(slice).toContain(".checkout-sticky .btn {");
    expect(slice).toContain("min-height: 56px;");
    expect(slice).toContain("border-radius: 14px; padding: 10px 16px;");
    expect(slice).toContain(
      "box-shadow: 0 6px 16px color-mix(in srgb, var(--primary) 28%, transparent);",
    );
    expect(slice).toContain("touch-action: manipulation;");
    expect(slice).toContain("outline: 3px solid var(--primary); outline-offset: 2px;");
    expect(slice).toContain(
      "@media (max-width: 767px) and (prefers-reduced-motion: reduce)",
    );
    expect(slice).toContain(".checkout-sticky .btn:active { transform: none; }");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
  });
});
