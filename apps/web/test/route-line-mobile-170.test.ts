import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 30: đường bay trực quan trên thẻ chuyến mobile.
 *  Source assertions cùng phong cách các slice trước; QA độc lập đo
 *  viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 30"));

describe("#170 slice 30 đường bay trực quan mobile", () => {
  it("giữ nguyên markup, aria-hidden và pill stops", () => {
    expect(app).toContain('<span className="line" aria-hidden="true" />');
    expect(app).toContain('leg.stops === 0 ? "stops direct" : "stops connecting"');
    expect(app).toContain('leg.stops === 0 ? "Bay thẳng"');
  });

  it("chỉ <=767px, desktop giữ gạch xám + máy bay đầu phải", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(css).toContain(
      ".duration .line { display: block; height: 2px; background: var(--border);",
    );
    expect(css).toContain('content: "✈"; position: absolute; right: -2px;');
  });

  it("đường gradient primary→accent SystemConfig, bo pill 3px", () => {
    expect(slice).toContain("height: 12px; margin: 5px 6px;");
    expect(slice).toContain("border-radius: var(--radius-pill);");
    expect(slice).toContain(
      "linear-gradient(90deg, var(--primary), var(--accent))",
    );
    expect(slice).toContain("center / 100% 3px no-repeat;");
    expect(slice).toContain("radial-gradient(circle, var(--surface) 0 2px, var(--accent) 3px 5px,");
  });

  it("chấm hai đầu primary/accent, máy bay giữa đường nền thẻ", () => {
    expect(slice).toContain(".duration .line::before {");
    expect(slice).toContain("border: 3px solid var(--primary);");
    expect(slice).toContain("transform: translateY(-50%);");
    expect(slice).toContain(".duration .line::after {");
    expect(slice).toContain("left: 50%; top: 50%;");
    expect(slice).toContain("transform: translate(-50%, -50%);");
    expect(slice).toContain("background: var(--surface);");
    expect(slice).toContain("font-size: 16px; line-height: 1;");
  });

  it("không ellipsis, không hard-code màu thương hiệu trong slice", () => {
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
  });
});
