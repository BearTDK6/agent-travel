import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 26: thanh bước đặt vé mobile app-like. Source
 *  assertions cùng phong cách các slice trước; QA độc lập đo
 *  viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 26"));

describe("#170 slice 26 steps mobile", () => {
  it("giữ nguyên markup + aria-current thanh bước", () => {
    expect(app).toContain('<ol className="steps" aria-label="Các bước đặt vé">');
    expect(app).toContain('aria-current={i === stepIdx ? "step" : undefined}');
    expect(app).toContain('<span className="step-num">{i + 1}</span>');
    expect(app).toContain('<span className="step-label">{label}</span>');
  });

  it("thẻ tiến trình bo 16, áp dụng cả dải 641-767px", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain("padding: 12px 8px 10px;");
    expect(slice).toContain("border-radius: 16px; box-shadow: var(--shadow-card);");
    expect(slice).toContain("flex-direction: column; gap: 5px;");
    expect(slice).toContain("background: transparent;");
  });

  it("đường nối giữa các vòng, đoạn đã qua màu success", () => {
    expect(slice).toContain(".steps li:not(:last-child)::after {");
    expect(slice).toContain("left: calc(50% + 18px); right: calc(-50% + 18px);");
    expect(slice).toContain("height: 2px; border-radius: var(--radius-pill);");
    expect(slice).toContain(
      ".steps li.done:not(:last-child)::after { background: var(--success); }",
    );
  });

  it("vòng số 28px, active primary, done success, chưa tới muted", () => {
    expect(slice).toContain("width: 28px; height: 28px; font-size: 13px;");
    expect(slice).toContain("background: var(--bg); border: 2px solid var(--border);");
    expect(slice).toContain(".steps li.active { color: var(--primary); font-weight: 800; }");
    expect(slice).toContain(
      "background: var(--primary); border-color: var(--primary);",
    );
    expect(slice).toContain(".steps li.done { color: var(--success-text); font-weight: 700; }");
    expect(slice).toContain(
      "background: var(--success); border-color: var(--success);",
    );
    expect(slice).toContain(".steps .step-label { line-height: 1.35; }");
  });
});
