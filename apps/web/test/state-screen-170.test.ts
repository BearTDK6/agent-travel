import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 20: màn trạng thái app-like + thanh bước chỉ ở luồng
 *  đặt vé. Source assertions cùng phong cách các slice trước; QA
 *  độc lập đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 20"));

describe("#170 slice 20 state screens + steps scope", () => {
  it("thanh bước chỉ render khi stepIdx >= 0 (không ở Tra cứu/Hỗ trợ/404)", () => {
    expect(app).toContain("{stepIdx >= 0 && (");
    expect(app).toContain('className="steps" aria-label="Các bước đặt vé"');
    expect(app).toContain(
      'const stepIdx = screen === "search" ? 0 : screen === "results" ? 1 : screen === "checkout" ? 2 : screen === "order" && orderId ? 3 : -1;',
    );
  });

  it("404 / thiếu mã đơn / đang tải hỗ trợ dùng state-screen + icon aria-hidden", () => {
    expect(app.match(/className="card state-screen"/g)).toHaveLength(3);
    expect(app.match(/className="state-icon" aria-hidden="true"/g)).toHaveLength(3);
    expect(app).toContain("<h1>Không tìm thấy trang</h1>");
    expect(app).toContain("<h1>Thiếu mã đơn</h1>");
    expect(app).toContain("Không tìm thấy mã đơn trong đường dẫn.");
    expect(app).toContain("Đang tải màn hình hỗ trợ nội bộ…");
  });

  it("icon vòng tròn màu brand từ SystemConfig, tiêu đề 24px, chữ 15px", () => {
    expect(slice).toContain(".state-screen { text-align: center; }");
    expect(slice).toContain("width: 72px; height: 72px;");
    expect(slice).toContain("border-radius: 50%; background: var(--bg); color: var(--primary);");
    expect(slice).toContain(".state-screen h1 { margin: 0 0 8px; font-size: 24px; line-height: 1.3; }");
    expect(slice).toContain("color: var(--muted); font-size: 15px; line-height: 1.6;");
  });

  it("mobile CTA full-width >=52px; desktop giới hạn 560px không regress", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(".state-screen { border-radius: 16px; padding: 28px 20px; }");
    expect(slice).toContain("display: flex; width: 100%; min-height: 52px;");
    expect(slice).toContain("@media (min-width: 768px)");
    expect(slice).toContain(".state-screen { max-width: 560px; margin-inline: auto; padding: 36px 32px; }");
  });
});
