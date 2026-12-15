import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 38: bộ lọc + form vận hành hỗ trợ mobile <=767px.
 *  Source assertions cùng phong cách các slice trước; QA độc lập
 *  đo viewport. */
const support = readFileSync(
  new URL("../src/SupportScreen.tsx", import.meta.url),
  "utf8",
);
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 38"));

describe("#170 slice 38 bộ lọc + form vận hành hỗ trợ mobile", () => {
  it("giữ nguyên markup bộ lọc, hàng chờ và form ghi bằng chứng", () => {
    expect(support).toContain('<form className="card support-filters"');
    expect(support).toContain('aria-label="Hàng chờ vận hành"');
    expect(support).toContain("aria-pressed={filters.queue === q.id}");
    expect(support).toContain('<fieldset className="support-ops-form">');
    expect(support).toContain("<legend>Ghi bằng chứng hoàn tiền</legend>");
    expect(support).toContain("<strong>không chuyển tiền</strong>");
  });

  it("chỉ mobile <=767px, thẻ bộ lọc bo 20 nhãn 15/700 input bo 14", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(".card.support-filters {");
    expect(slice).toContain("border-radius: 20px; padding: 16px; gap: 14px;");
    expect(slice).toContain(".support-filters .field label {");
    expect(slice).toContain("font-size: 15px; font-weight: 700; line-height: 1.4;");
    expect(slice).toContain(
      ".support-filters .field input, .support-filters .field select {",
    );
    expect(slice).toContain("border-radius: 14px; padding: 12px 14px;");
    expect(slice).toContain(".support-filters > .btn {");
    expect(slice).toContain("min-height: 56px; border-radius: 14px;");
  });

  it("hàng chờ đang chọn bóng tint primary, focus-visible rõ", () => {
    expect(slice).toContain('.support-queues .btn[aria-pressed="true"] {');
    expect(slice).toContain(
      "box-shadow: 0 6px 16px color-mix(in srgb, var(--primary) 30%, transparent);",
    );
    expect(slice).toContain(".support-queues .btn:focus-visible {");
    expect(slice).toContain("outline: 3px solid var(--primary); outline-offset: 2px;");
  });

  it("form vận hành nền tint token, legend pill, lưu ý/gợi ý đọc rõ", () => {
    expect(slice).toContain(".support-ops-form {");
    expect(slice).toContain(
      "background: color-mix(in srgb, var(--primary) 4%, var(--surface));",
    );
    expect(slice).toContain(".support-ops-form legend {");
    expect(slice).toContain("border-radius: var(--radius-pill); padding: 5px 14px;");
    expect(slice).toContain("font-size: 15px; font-weight: 800; line-height: 1.35;");
    expect(slice).toContain(".support-ops-form > .muted {");
    expect(slice).toContain("margin: 0; font-size: 15px; line-height: 1.55;");
    expect(slice).toContain(".support-ops-form .field small.muted {");
    expect(slice).toContain("font-size: 14px; line-height: 1.5; overflow-wrap: anywhere;");
    expect(slice).toContain(".support-ops-form .btn {");
  });

  it("reduced-motion tắt transition, không ellipsis/màu cứng trong slice", () => {
    expect(slice).toContain(
      "@media (max-width: 767px) and (prefers-reduced-motion: reduce)",
    );
    expect(slice).toContain(".support-queues .btn { transition: none; }");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
  });
});
