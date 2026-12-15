import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 67: vỏ thẻ chuyến bay mobile <=767px. Source
 *  assertions cùng phong cách các slice trước; QA đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 67"));

describe("#170 slice 67 offer card mobile", () => {
  it("thẻ chuyến bay giữ nguyên markup một chiều + khứ hồi", () => {
    expect(app.match(/className="card offer"/g)).toHaveLength(1);
    expect(app).toContain('className="offer-legs"');
    expect(app).toContain('className="offer-head"');
  });

  it("chỉ mobile <=767px, không cắt nội dung dài", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).toContain("overflow-wrap: anywhere; min-width: 0;");
  });

  it("vỏ thẻ bo 20 padding 18 cùng hệ thẻ lân cận", () => {
    expect(slice).toContain("main .card.offer {");
    expect(slice).toContain("border-radius: 20px; padding: 18px;");
    expect(slice).toContain("box-shadow: var(--shadow-card);");
  });

  it("khối chặng inset bo 14 nền token, số tabular", () => {
    expect(slice).toContain(".card.offer > .offer-head,");
    expect(slice).toContain(".card.offer > .offer-legs {");
    expect(slice).toContain("background: var(--bg); border: 1px solid var(--border);");
    expect(slice).toContain("border-radius: 14px; padding: 14px;");
    expect(slice).toContain("font-variant-numeric: tabular-nums;");
  });

  it("không màu cứng, không đụng gói cước/thao tác chọn gói", () => {
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
    expect(slice).not.toContain(".compare-toggle");
    expect(slice).not.toContain(".show-more");
  });
});
