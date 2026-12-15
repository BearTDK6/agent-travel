import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 17: khung chung mobile (footer/banner/alert/thẻ trạng thái).
 *  Source assertions cùng phong cách các slice trước; QA độc lập đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 17"));

describe("#170 slice 17 chrome mobile", () => {
  it("banner demo chữ 14px, safe-area ngang", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain("font-size: 14px; line-height: 1.5;");
    expect(slice).toContain("env(safe-area-inset-left)");
    expect(app).toContain('className="demo-banner"');
  });

  it("alert bo 14px, nút thử lại >=48px full-width", () => {
    expect(slice).toContain("border-radius: 14px; padding: 14px 16px;");
    expect(slice).toContain(".alert .btn {");
    expect(slice).toContain("width: 100%; min-height: 48px;");
  });

  it("thẻ trạng thái/lỗi toàn màn nút >=52px", () => {
    expect(slice).toContain('main .card[role="alert"] .btn, main .card[role="status"] .btn {');
    expect(slice).toContain("width: 100%; min-height: 52px;");
    expect(slice).toContain("border-radius: 16px; padding: 18px 16px; line-height: 1.55;");
  });

  it("footer chữ 14px, link vùng chạm >=44px, safe-area đáy", () => {
    expect(slice).toContain(".footer a {");
    expect(slice).toContain("min-height: 44px; padding: 6px 8px;");
    expect(slice).toContain("padding-bottom: calc(24px + env(safe-area-inset-bottom));");
    expect(app).toContain('className="container footer"');
  });
});
