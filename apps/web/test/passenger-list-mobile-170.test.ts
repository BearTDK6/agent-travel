import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 50: danh sách hành khách thẻ đơn mobile <=767px.
 *  Source assertions cùng phong cách các slice trước; QA độc lập
 *  đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 50"));

describe("#170 slice 50 passenger list mobile", () => {
  it("gắn class passenger-list cho cả hai danh sách, giữ nội dung", () => {
    expect(app.match(/<ul className="passenger-list">/g)).toHaveLength(2);
    expect(app).toContain("{x.lastName} {x.firstName} — {PASSENGER_LABEL[x.type] ?? x.type}");
    expect(app).toContain("đi cùng ${order.passengers[x.associatedAdultIndex].lastName}");
  });

  it("chỉ mobile <=767px, lưới một cột gap 10 không bullet", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(".card.order .passenger-list {");
    expect(slice).toContain("list-style: none; margin: 0 0 12px; padding: 0;");
    expect(slice).toContain("display: grid; gap: 10px;");
  });

  it("mỗi hành khách thẻ inset bo 16 viền trái primary", () => {
    expect(slice).toContain("background: var(--bg); border: 1px solid var(--border);");
    expect(slice).toContain("border-left: 5px solid var(--primary);");
    expect(slice).toContain("border-radius: 16px; padding: 12px 14px;");
  });

  it("chữ 15/1.6 tabular, tên dài xuống dòng không cắt", () => {
    expect(slice).toContain("font-size: 15px; line-height: 1.6;");
    expect(slice).toContain("font-variant-numeric: tabular-nums;");
    expect(slice).toContain("overflow-wrap: anywhere; min-width: 0;");
  });

  it("không ellipsis, không màu cứng", () => {
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
  });
});
