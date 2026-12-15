import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 2: bottom nav app shell mobile.
 *  Source assertions (suite không có browser), cùng phong cách
 *  slice 1; đo layout thật do QA độc lập kiểm chứng viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 2"));

describe("#170 slice 2 bottom nav", () => {
  it("3 mục Tìm vé / Tra cứu / Hỗ trợ dùng lại handler hiện có", () => {
    expect(app).toContain('className="bottom-nav" aria-label="Điều hướng chính"');
    expect(app).toContain("<span>Tìm vé</span>");
    expect(app).toContain("<span>Tra cứu</span>");
    expect(app).toContain("<span>Hỗ trợ</span>");
    expect(app).toContain("onClick={resetToSearch}");
    expect(app).toContain("onClick={goLookup}");
    expect(app).toContain("onClick={goSupport}");
  });

  it("active state rõ: aria-current theo màn hình", () => {
    expect(app).toContain('aria-current={screen === "lookup" ? "page" : undefined}');
    expect(app).toContain('aria-current={screen === "support" ? "page" : undefined}');
    expect(slice).toContain(".bottom-nav button.active { color: var(--primary); }");
  });

  it("ẩn ở checkout + khi modal đổi giá mở, không che CTA", () => {
    expect(app).toContain('{screen !== "checkout" && !priceChange && (');
  });

  it("chỉ hiện mobile, safe-area, vùng chạm >=44px, app chừa chỗ đáy", () => {
    expect(css).toContain(".bottom-nav { display: none; }");
    expect(slice).toContain("@media (max-width: 640px)");
    expect(slice).toContain("env(safe-area-inset-bottom)");
    expect(slice).toContain("min-height: 52px;");
    expect(slice).toContain("padding-bottom: calc(61px + env(safe-area-inset-bottom));");
    expect(slice).toContain("touch-action: manipulation;");
  });

  it("header mobile bỏ nút Tra cứu/Hỗ trợ trùng bottom nav", () => {
    expect(app).toContain('className="btn ghost header-action" onClick={goLookup}');
    expect(app).toContain('className="btn ghost header-action" onClick={goSupport}');
    expect(slice).toContain(".header-action { display: none; }");
  });
});
