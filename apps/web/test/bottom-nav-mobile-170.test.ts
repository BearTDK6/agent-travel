import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 28: bottom nav mobile app-like (active pill, blur).
 *  Source assertions cùng phong cách các slice trước; QA độc lập đo
 *  viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 28"));

describe("#170 slice 28 bottom nav mobile", () => {
  it("giữ nguyên markup, handler, aria-current, ẩn checkout/modal", () => {
    expect(app).toContain('className="bottom-nav" aria-label="Điều hướng chính"');
    expect(app).toContain("{screen !== \"checkout\" && !priceChange && (");
    expect(app).toContain("onClick={resetToSearch}");
    expect(app).toContain("onClick={goLookup}");
    expect(app).toContain("onClick={goSupport}");
    expect(app).toContain('aria-current={screen === "lookup" ? "page" : undefined}');
  });

  it("chỉ <=640px, nền mờ blur bo góc trên, app chừa chỗ đáy mới", () => {
    expect(slice).toContain("@media (max-width: 640px)");
    expect(slice).toContain("border-radius: 18px 18px 0 0;");
    expect(slice).toContain("background: rgb(255 255 255 / 92%);");
    expect(slice).toContain("backdrop-filter: blur(12px);");
    expect(slice).toContain(
      ".app { padding-bottom: calc(76px + env(safe-area-inset-bottom)); }",
    );
    expect(slice).toContain("env(safe-area-inset-left)");
    expect(slice).toContain("env(safe-area-inset-right)");
  });

  it("vùng chạm 56px, icon 24px, nhãn 13px không tràn", () => {
    expect(slice).toContain("min-height: 56px; gap: 3px; padding: 6px 4px;");
    expect(slice).toContain("border-radius: 16px; font-size: 13px;");
    expect(slice).toContain(".bottom-nav svg { width: 24px; height: 24px; }");
    expect(slice).toContain(".bottom-nav button span { max-width: 100%; white-space: nowrap; }");
  });

  it("active pill tint primary SystemConfig + nhãn đậm + nét icon dày", () => {
    expect(slice).toContain("background: var(--bg); font-weight: 800;");
    expect(slice).toContain(
      "background: color-mix(in srgb, var(--primary) 12%, var(--surface));",
    );
    expect(slice).toContain(".bottom-nav button.active svg { stroke-width: 2.4; }");
  });

  it("focus-visible rõ trong pill, reduced-motion tắt chuyển động", () => {
    expect(slice).toContain("outline: 3px solid var(--primary); outline-offset: -3px;");
    expect(slice).toContain(
      "@media (max-width: 640px) and (prefers-reduced-motion: reduce)",
    );
    expect(slice).toContain(".bottom-nav button { transition: none; }");
    expect(slice).toContain(".bottom-nav button:active { transform: none; }");
  });
});
