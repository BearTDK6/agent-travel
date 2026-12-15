import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 18: header sticky mobile app shell.
 *  Source assertions cùng phong cách các slice trước; QA độc lập đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 18"));

describe("#170 slice 18 sticky header mobile", () => {
  it("header sticky top 0 ở <=767px, dưới sheet/modal", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(".header {");
    expect(slice).toContain("position: sticky; top: 0; z-index: 20;");
    expect(app).toContain('<header className="header">');
  });

  it("nền mờ blur + shadow nhẹ + safe-area đỉnh", () => {
    expect(slice).toContain("padding-top: env(safe-area-inset-top);");
    expect(slice).toContain("background: rgb(255 255 255 / 92%);");
    expect(slice).toContain("backdrop-filter: blur(12px);");
    expect(slice).toContain("box-shadow: 0 4px 16px rgb(26 36 33 / 8%);");
  });

  it("nội dung nhảy anchor không bị header che", () => {
    expect(slice).toContain("main { scroll-margin-top: 76px; }");
    expect(app).toContain('className="skip-link"');
  });
});
