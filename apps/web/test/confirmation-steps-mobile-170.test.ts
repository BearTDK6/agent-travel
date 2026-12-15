import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 45: timeline xác nhận + bước tiếp theo mobile <=767px.
 *  Source assertions cùng phong cách các slice trước;
 *  QA độc lập đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 45"));

describe("#170 slice 45 timeline xác nhận mobile", () => {
  it("giữ markup timeline, aria-current và next-step cũ", () => {
    expect(app).toContain('<ol className="confirmation-steps" aria-label="Tiến trình đơn">');
    expect(app).toContain('aria-current={step.state === "current" ? "step" : undefined}');
    expect(app).toContain('<p className="next-step"><strong>Bước tiếp theo:</strong>');
  });

  it("chỉ mobile <=767px, timeline thẻ inset nền bg bo 16", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain("background: var(--bg); border-radius: 16px;");
    expect(slice).toContain("padding: 10px 12px 10px 40px;");
    expect(slice).toContain("font-size: 15px; line-height: 1.55; overflow-wrap: anywhere;");
  });

  it("chấm 14px, đường nối căn giữa chấm", () => {
    expect(slice).toContain("left: 14px; top: 14px; width: 14px; height: 14px;");
    expect(slice).toContain("left: 20px; top: 32px; bottom: -8px; width: 2px;");
  });

  it("bước hiện tại tint primary bo 12 bỏ gạch chân, done/attention đậm", () => {
    expect(slice).toContain("background: color-mix(in srgb, var(--primary) 10%, var(--surface));");
    expect(slice).toContain("border-radius: 12px; color: var(--primary);");
    expect(slice).toContain("font-weight: 800; text-decoration: none;");
    expect(slice).toContain(".step-attention { font-weight: 800; }");
  });

  it("next-step viền trái primary 5px bo 16, không ellipsis/màu cứng", () => {
    expect(slice).toContain("border-radius: 16px; border-left: 5px solid var(--primary);");
    expect(slice).toContain("padding: 14px 16px; font-size: 15px; line-height: 1.6;");
    expect(slice).toContain(".card.order .next-step strong { color: var(--primary); font-weight: 800; }");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
  });
});
