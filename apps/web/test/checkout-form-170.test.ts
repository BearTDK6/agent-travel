import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 10: form hành khách/liên hệ mobile + micro-interactions.
 *  Source assertions (suite không có browser), cùng phong cách các
 *  slice trước; đo layout thật do QA độc lập kiểm chứng viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 10"));

describe("#170 slice 10 checkout form mobile", () => {
  it("họ/tên hành khách viết hoa, tắt spellcheck, enter next", () => {
    expect(app).toContain('autoComplete="family-name"');
    expect(app).toContain('autoComplete="given-name"');
    expect(app.match(/autoCapitalize="characters" spellCheck=\{false\} enterKeyHint="next"/g)).toHaveLength(2);
  });

  it("liên hệ: bàn phím email/tel đúng loại, enter next/done", () => {
    expect(app).toContain('autoCapitalize="words" enterKeyHint="next"');
    expect(app).toContain('inputMode="email" autoCapitalize="none" spellCheck={false} enterKeyHint="next"');
    expect(app).toContain('inputMode="tel" enterKeyHint="done"');
    expect(app).toContain('autoComplete="email"');
    expect(app).toContain('autoComplete="tel"');
  });

  it("input/select checkout mobile cao >=52px chữ 16px, checkbox 24px", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(".checkout-grid .field input, .checkout-grid .field select {");
    expect(slice).toContain("min-height: 52px; font-size: 16px;");
    expect(slice).toContain(".checkout-grid .terms input { width: 24px; height: 24px; min-height: 24px; }");
  });

  it("nút nhấn scale nhẹ, reduced-motion tắt transition/transform", () => {
    expect(slice).toContain(".btn:active:not(:disabled) { transform: scale(.98); }");
    expect(slice).toContain("touch-action: manipulation;");
    expect(slice).toContain("@media (prefers-reduced-motion: reduce)");
    expect(slice).toContain(".btn { transition: none; }");
  });
});
