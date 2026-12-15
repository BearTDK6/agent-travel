import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 57: đoạn trạng thái thường trong payment-box
 *  mobile <=767px. Source assertions cùng phong cách các slice
 *  trước; QA độc lập đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 57"));

describe("#170 slice 57 payment status mobile", () => {
  it("giữ nội dung trạng thái thanh toán và aria-live", () => {
    expect(app).toContain("Đang kiểm tra trạng thái thanh toán…");
    expect(app).toContain("Phiên thanh toán đang mở");
    expect(app).toContain("Đang đối soát với cổng thanh toán…");
    expect(app).toContain("Thanh toán (chỉ xem)");
    expect(app).toContain('className="visually-hidden" role="status"');
  });

  it("chỉ mobile <=767px, loại trừ confirmation/retrieve/amount/alert/CTA", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(
      ".payment-box:not(.confirmation-box):not(.retrieve-comparison)",
    );
    expect(slice).toContain(
      "> p:not(.alert):not(.visually-hidden):not(.payment-amount):not(:has(> .btn)) {",
    );
  });

  it("mỗi đoạn thường hàng inset bo 14 nền token", () => {
    expect(slice).toContain("background: var(--bg); border: 1px solid var(--border);");
    expect(slice).toContain("border-radius: 14px; padding: 12px 14px; margin: 12px 0 0;");
  });

  it("chữ 15/1.6 tabular, strong 800, không cắt nội dung dài", () => {
    expect(slice).toContain("font-size: 15px; line-height: 1.6;");
    expect(slice).toContain("font-variant-numeric: tabular-nums;");
    expect(slice).toContain("overflow-wrap: anywhere");
    expect(slice).toContain("font-weight: 800;");
    expect(slice).not.toContain("text-overflow: ellipsis");
  });

  it("không màu cứng, không đụng countdown/CTA styling", () => {
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
    expect(slice).not.toContain(".payment-countdown {");
    expect(slice).not.toContain(".btn {");
    expect(slice).not.toContain("min-height");
  });
});
