import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 75: vỏ thẻ bộ lọc hỗ trợ mobile <=767px.
 *  Source assertions cùng phong cách các slice trước; QA đo viewport. */
const screen = readFileSync(new URL("../src/SupportScreen.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 75"));

describe("#170 slice 75 support filters shell mobile", () => {
  it("giữ nguyên markup thẻ bộ lọc + hàng chờ vận hành", () => {
    expect(screen.match(/className="card support-filters"/g)).toHaveLength(1);
    expect(screen).toContain('className="support-queues" role="group" aria-label="Hàng chờ vận hành"');
    expect(screen).toContain("aria-pressed={filters.queue === q.id}");
  });

  it("chỉ mobile <=767px, không cắt nội dung dài", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).toContain("min-width: 0;");
  });

  it("vỏ thẻ đệm 18 khoảng cách 16 kèm bóng thẻ", () => {
    expect(slice).toContain(".card.support-filters {");
    expect(slice).toContain("padding: 18px; gap: 16px;");
    expect(slice).toContain("box-shadow: var(--shadow-card);");
  });

  it("hàng chờ inset bo 14 nền token đệm 10", () => {
    expect(slice).toContain(".support-filters > .support-queues {");
    expect(slice).toContain("background: var(--bg); border: 1px solid var(--border);");
    expect(slice).toContain("border-radius: 14px; padding: 10px;");
    expect(slice).toContain("scroll-padding-inline: 10px;");
  });

  it("không màu cứng, không đụng điều khiển bên trong", () => {
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
    expect(slice).not.toContain(".btn");
    expect(slice).not.toContain("min-height");
  });
});
