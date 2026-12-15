import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 35: nhãn trạng thái ca hỗ trợ (badge/code/flags)
 *  mobile <=767px. Source assertions cùng phong cách các slice
 *  trước; QA độc lập đo viewport. */
const support = readFileSync(
  new URL("../src/SupportScreen.tsx", import.meta.url),
  "utf8",
);
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 35"));

describe("#170 slice 35 nhãn trạng thái ca hỗ trợ mobile", () => {
  it("giữ nguyên markup badge/code/flags và handler chọn ca", () => {
    expect(support).toContain('<span className="badge danger">Quá hạn</span>');
    expect(support).toContain('<span className="badge warn">Sắp tới hạn</span>');
    expect(support).toContain(
      '<span className="code">{supportStatusLabel(c.status)}</span>',
    );
    expect(support.split('className="support-flags"').length - 1).toBe(2);
    expect(support).toContain("onClick={() => void openCase(c.orderId)}");
  });

  it("chỉ mobile <=767px, badge pill 13px/800 có chấm currentColor", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(".support-case .badge {");
    expect(slice).toContain("display: inline-flex; align-items: center; gap: 6px;");
    expect(slice).toContain("min-height: 26px; padding: 4px 10px;");
    expect(slice).toContain("font-size: 13px; font-weight: 800; line-height: 1.3;");
    expect(slice).toContain(".support-case .badge::before {");
    expect(slice).toContain("border-radius: 50%; background: currentColor;");
  });

  it("chip trạng thái pill tint primary, không cắt chữ", () => {
    expect(slice).toContain(".support-case-head .code {");
    expect(slice).toContain("border-radius: var(--radius-pill); padding: 3px 10px;");
    expect(slice).toContain(
      "background: color-mix(in srgb, var(--primary) 8%, var(--surface));",
    );
    expect(slice).toContain(
      "border-color: color-mix(in srgb, var(--primary) 35%, var(--border));",
    );
    expect(slice).toContain("overflow-wrap: anywhere;");
  });

  it("flags thành khối cảnh báo warning token, meta 14px/1.55", () => {
    expect(slice).toContain(".support-case small { font-size: 14px; line-height: 1.55; }");
    expect(slice).toContain(".support-case .support-flags {");
    expect(slice).toContain("border: 1px solid var(--warning-border); border-radius: 10px;");
    expect(slice).toContain("background: var(--warning-bg);");
    expect(slice).toContain("font-size: 14px; font-weight: 700; line-height: 1.5;");
  });

  it("thẻ đang chọn shadow inset, focus-visible rõ, reduced-motion tắt", () => {
    expect(slice).toContain(".support-case.active {");
    expect(slice).toContain("box-shadow: inset 0 0 0 1px var(--primary);");
    expect(slice).toContain(".support-case:focus-visible {");
    expect(slice).toContain("outline: 3px solid var(--primary); outline-offset: 2px;");
    expect(slice).toContain(
      "@media (max-width: 767px) and (prefers-reduced-motion: reduce)",
    );
    expect(slice).toContain(".support-case { transition: none; }");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
  });
});
