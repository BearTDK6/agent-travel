import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 24: thanh tóm tắt kết quả + hộp xác nhận + chân khứ
 *  hồi mobile app-like. Source assertions cùng phong cách các slice
 *  trước; QA độc lập đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 24"));

describe("#170 slice 24 summary-bar + confirmation-box + offer legs mobile", () => {
  it("giữ nguyên markup summary-bar, confirmation-box và nhãn chiều", () => {
    expect(app).toContain('<div className="card summary-bar">');
    expect(app).toContain("Sửa tìm kiếm");
    expect(app).toContain('<div className="payment-box confirmation-box">');
    expect(app).toContain('<ol className="confirmation-steps" aria-label="Tiến trình đơn">');
    expect(app).toContain('<div className="offer-legs">');
    expect(app).toContain('<small className="leg-label">{label}</small>');
  });

  it("summary-bar bo 16/padding 16, tiêu đề 18px/800 primary, dòng phụ 14px", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain("border-radius: 16px; padding: 16px; gap: 12px; align-items: flex-start;");
    expect(slice).toContain("display: block; font-size: 18px; font-weight: 800; line-height: 1.35;");
    expect(slice).toContain("color: var(--primary); overflow-wrap: anywhere;");
    expect(slice).toContain(".summary-bar small { font-size: 14px; line-height: 1.55; margin-top: 4px; }");
    expect(slice).toContain(".summary-bar .btn { border-radius: 12px; font-size: 16px; }");
  });

  it("hai chiều cách 14px, leg-label chip pill accent-text không tràn", () => {
    expect(slice).toContain(".offer-legs { gap: 14px; }");
    expect(slice).toContain(".offer-legs .offer-head + .offer-head { padding-top: 14px; }");
    expect(slice).toContain("display: inline-block; padding: 3px 10px; margin-bottom: 6px;");
    expect(slice).toContain("border: 1px solid var(--border); border-radius: var(--radius-pill);");
    expect(slice).toContain("background: var(--bg); color: var(--accent-text);");
    expect(slice).toContain("font-size: 13px; font-weight: 800; letter-spacing: .04em;");
  });

  it("confirmation-box viền trái primary, bước tiến trình 15px", () => {
    expect(slice).toContain(".confirmation-box { border-left: 4px solid var(--primary); }");
    expect(slice).toContain(".confirmation-box .confirmation-steps li { font-size: 15px; line-height: 1.5; }");
  });

  it("chứng từ từng khách thẻ bo 12, h4 primary, mã xuống dòng không cắt", () => {
    expect(slice).toContain("margin: 16px 0 8px; font-size: 16px; font-weight: 800;");
    expect(slice).toContain(".confirmation-box ul { list-style: none; padding-left: 0; margin: 0; }");
    expect(slice).toContain("border-radius: 12px; padding: 10px 12px; margin-bottom: 8px;");
    expect(slice).toContain("font-size: 15px; line-height: 1.55; overflow-wrap: anywhere;");
    expect(slice).toContain("font-variant-numeric: tabular-nums; letter-spacing: .02em;");
  });
});
