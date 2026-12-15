import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 56: đoạn xác nhận tiền/hoàn trong confirmation-box
 *  mobile <=767px. Source assertions cùng phong cách các slice
 *  trước; QA độc lập đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 56"), css.indexOf("#170 slice 57"));

describe("#170 slice 56 confirmation amounts mobile", () => {
  it("giữ nội dung xác nhận tiền, hoàn và aria-live", () => {
    expect(app).toContain('className="payment-box confirmation-box"');
    expect(app).toContain('className="visually-hidden" role="status"');
    expect(app).toContain("Số tiền máy chủ ghi nhận:");
    expect(app).toContain("Số tiền đã ghi nhận hoàn:");
    expect(app).toContain("Chứng từ đã đủ trên hệ thống");
  });

  it("chỉ mobile <=767px, loại trừ alert/muted/visually-hidden", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(
      ".confirmation-box > p:not(.alert):not(.muted):not(.visually-hidden) {",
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

  it("không màu cứng, không đụng timeline/chứng từ/CTA", () => {
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
    expect(slice).not.toContain(".confirmation-steps");
    expect(slice).not.toContain(".ticket-docs");
    expect(slice).not.toContain(".btn");
  });
});
