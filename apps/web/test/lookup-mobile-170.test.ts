import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 11: màn Tra cứu đơn mobile app-like.
 *  Source assertions (suite không có browser), cùng phong cách các
 *  slice trước; đo layout thật do QA độc lập kiểm chứng viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 11"));

describe("#170 slice 11 lookup mobile", () => {
  it("mã đơn/PNR viết hoa, tắt spellcheck, enter next", () => {
    expect(app).toContain('className="card lookup-card"');
    expect(app).toContain('autoCapitalize="characters" enterKeyHint="next" spellCheck={false}');
    expect(slice).toContain("#lookup-code { text-transform: uppercase;");
  });

  it("liên hệ không tự viết hoa, tắt spellcheck, enter done", () => {
    expect(app).toContain('autoCapitalize="none" spellCheck={false} enterKeyHint="done"');
    expect(app).toContain('autoComplete="email"');
  });

  it("OTP pattern số + enter done, giữ one-time-code", () => {
    expect(app).toContain('inputMode="numeric" autoComplete="one-time-code"');
    expect(app).toContain('pattern="[0-9]*" enterKeyHint="done"');
  });

  it("mobile: input 56px/16px, OTP lớn căn giữa, nút >=52px", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(".lookup-card .field input { min-height: 56px; font-size: 16px; }");
    expect(slice).toContain("min-height: 64px; font-size: 28px;");
    expect(slice).toContain("letter-spacing: .35em; text-align: center;");
    expect(slice).toContain(".lookup-card .modal-actions .btn { min-height: 52px; }");
  });
});
