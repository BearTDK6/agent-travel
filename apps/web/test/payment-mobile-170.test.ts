import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 21: hộp thanh toán mobile app-like. Source assertions
 *  cùng phong cách các slice trước; QA độc lập đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 21"));

describe("#170 slice 21 payment box mobile", () => {
  it("dòng số tiền + đếm ngược có class riêng, giữ nguyên câu chữ/aria", () => {
    expect(app).toContain('<p className="payment-amount">');
    expect(app).toContain(
      '<span className="payment-countdown" aria-hidden="true">{formatCountdown(countdown)}</span>',
    );
    expect(app).toContain("Số tiền phiên thanh toán (máy chủ ghi nhận):");
    expect(app).toContain("Tổng tiền cần thanh toán:");
  });

  it("số tiền 26px tabular nowrap xuống hàng riêng trên mobile", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(".payment-box { border-radius: 16px; padding: 16px; }");
    expect(slice).toContain(".payment-box h3 { font-size: 19px;");
    expect(slice).toContain("display: block; margin-top: 2px;");
    expect(slice).toContain("font-size: 26px; line-height: 1.2; font-weight: 800;");
    expect(slice).toContain("font-variant-numeric: tabular-nums; white-space: nowrap;");
  });

  it("đếm ngược chip pill tabular, không cắt", () => {
    expect(slice).toContain(".payment-countdown {");
    expect(slice).toContain("border-radius: var(--radius-pill); background: var(--surface);");
    expect(slice).toContain("font-weight: 700; font-variant-numeric: tabular-nums;");
  });

  it("nút thanh toán full-width: primary 56px, ghost/link 52px; alert 15px", () => {
    expect(slice).toContain("display: flex; width: 100%; min-height: 52px;");
    expect(slice).toContain(".card.order .payment-box .btn.primary,");
    expect(slice).toContain(".payment-box .btn.primary { min-height: 56px; font-size: 17px; }");
    expect(slice).toContain(".payment-box .alert { font-size: 15px; line-height: 1.55; }");
    // Khóa thanh toán thật vẫn nguyên câu chữ demo.
    expect(app).toContain("Thanh toán (bản demo chưa thu tiền thật)");
  });
});
