import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 25: đầu thẻ chuyến bay mobile app-like. Source
 *  assertions cùng phong cách các slice trước; QA độc lập đo
 *  viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 25"));

describe("#170 slice 25 offer head mobile", () => {
  it("giữ nguyên markup LegSummary", () => {
    expect(app).toContain('<div className="offer-head">');
    expect(app).toContain('<div className="airline">');
    expect(app).toContain('<div className="duration">');
    expect(app).toContain('leg.stops === 0 ? "stops direct" : "stops connecting"');
    expect(app).toContain("<sup> +{offset} ngày</sup>");
  });

  it("thẻ offer bo 16/padding 16, hãng 17px/800, dòng phụ tabular", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(".card.offer { border-radius: 16px; padding: 16px; }");
    expect(slice).toContain(".offer-head { gap: 12px; }");
    expect(slice).toContain("font-size: 17px; font-weight: 800; line-height: 1.3;");
    expect(slice).toContain(".airline small:not(.leg-label) {");
    expect(slice).toContain("font-variant-numeric: tabular-nums; overflow-wrap: anywhere;");
  });

  it("giờ 24px tabular nowrap, mã sân bay 14px/700 giãn chữ", () => {
    expect(slice).toContain(".times { gap: 10px; align-items: flex-start; }");
    expect(slice).toContain("font-size: 24px; line-height: 1.2; letter-spacing: -.01em;");
    expect(slice).toContain(".times > div > small {");
    expect(slice).toContain("font-size: 14px; font-weight: 700;");
    expect(slice).toContain("letter-spacing: .04em; line-height: 1.4;");
  });

  it("nhãn +N ngày pill warning không cắt", () => {
    expect(slice).toContain(".times sup {");
    expect(slice).toContain("border-radius: var(--radius-pill); background: var(--warning-bg);");
    expect(slice).toContain("border: 1px solid var(--warning-border); color: var(--warning-text);");
    expect(slice).toContain("font-size: 11px; font-weight: 800; line-height: 1.5;");
    expect(slice).toContain("vertical-align: super; white-space: nowrap;");
  });

  it("thời lượng tabular, pill stops 13px", () => {
    expect(slice).toContain(".duration { min-width: 64px; padding-top: 2px; }");
    expect(slice).toContain(".duration > small:first-child {");
    expect(slice).toContain("font-size: 13px; line-height: 1.4;");
    expect(slice).toContain(".duration .line { margin: 7px 0; }");
    expect(slice).toContain("display: inline-block;");
    expect(slice).toContain("padding: 3px 10px;");
    expect(slice).toContain("font-size: 13px; line-height: 1.45;");
  });
});
