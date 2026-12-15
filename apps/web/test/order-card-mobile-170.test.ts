import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 64: vỏ thẻ đơn mobile <=767px. Source assertions
 *  cùng phong cách các slice trước; QA độc lập đo viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 64"));

describe("#170 slice 64 order card mobile", () => {
  it("hai thẻ đơn giữ nguyên markup và nội dung muted trực tiếp", () => {
    expect(app.match(/className="card order"/g)).toHaveLength(2);
    expect(app).toContain("Liên hệ: {order.contact.name}");
    expect(app).toContain("Bạn có thể tải lại trang này");
    expect(app).toContain("Tra cứu chỉ để xem đơn");
  });

  it("chỉ mobile <=767px, không cắt nội dung dài", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).not.toContain("text-overflow: ellipsis");
  });

  it("vỏ thẻ bo 20 padding 18 cùng hệ thẻ lân cận", () => {
    expect(slice).toContain("main .card.order {");
    expect(slice).toContain("border-radius: 20px; padding: 18px;");
    expect(slice).toContain("box-shadow: var(--shadow-card);");
  });

  it("đoạn muted trực tiếp inset chữ 15/1.6 tabular", () => {
    expect(slice).toContain(".card.order > p.muted {");
    expect(slice).toContain("background: var(--bg); border: 1px solid var(--border);");
    expect(slice).toContain("border-radius: 14px; padding: 12px 14px; margin: 12px 0 0;");
    expect(slice).toContain("font-size: 15px; line-height: 1.6;");
    expect(slice).toContain("font-variant-numeric: tabular-nums;");
    expect(slice).toContain("overflow-wrap: anywhere");
  });

  it("không màu cứng, không đụng banner/bước tiếp theo bên trong", () => {
    expect(slice).not.toMatch(/#[0-9a-f]{6}/i);
    expect(slice).not.toContain(".status-banner");
    expect(slice).not.toContain(".next-step");
    expect(slice).not.toContain(".visually-hidden");
  });
});
