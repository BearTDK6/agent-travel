import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 13: màn trạng thái đơn + xác nhận mobile app-like.
 *  Source assertions (suite không có browser), cùng phong cách các
 *  slice trước; đo layout thật do QA độc lập kiểm chứng viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 13"));

describe("#170 slice 13 order screen mobile", () => {
  it("banner trạng thái + mã PNR nổi bật trên mobile", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(".card.order .status-banner { border-radius: 16px;");
    expect(slice).toContain(".card.order .status-banner h2 { font-size: 22px;");
    expect(slice).toContain(".card.order .hold-code { font-size: 24px;");
    expect(app).toContain("Đã giữ chỗ thành công");
    expect(app).toContain("Mã đặt chỗ (PNR)");
  });

  it("order-facts thẻ 2 cột, số tiền không cắt", () => {
    expect(slice).toContain(".card.order .order-facts { grid-template-columns: 1fr 1fr;");
    // QA #184: mã đơn dài xuống dòng thay vì ellipsis cắt mất mã.
    expect(slice).toContain("overflow-wrap: anywhere; line-height: 1.4;");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(app).toContain('className="order-facts"');
  });

  it("timeline xác nhận dọc có chấm + đường nối, giữ nhãn chữ", () => {
    expect(slice).toContain(".confirmation-steps { flex-direction: column; gap: 0; }");
    expect(slice).toContain(".confirmation-steps li::before");
    expect(slice).toContain(".confirmation-steps li:not(:last-child)::after");
    expect(app).toContain("(đang xử lý)");
    expect(app).toContain("(cần kiểm tra)");
  });

  it("từng chiều/Retrieve dạng thẻ, nút thanh toán >=52px", () => {
    expect(slice).toContain(".order-legs li, .retrieve-comparison li {");
    expect(slice).toContain("overflow-wrap: anywhere; line-height: 1.55;");
    expect(slice).toContain(".card.order .payment-box .btn { width: 100%; min-height: 52px; }");
  });
});
