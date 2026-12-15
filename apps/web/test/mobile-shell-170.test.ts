import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 1: 6 lỗi quan sát trên thiết bị thật 2026-12-15.
 *  Source assertions (suite không có browser), cùng phong cách
 *  OTA-048/069; đo layout thật do QA độc lập kiểm chứng viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const indexHtml = readFileSync(new URL("../index.html", import.meta.url), "utf8");

describe("#170 slice 1 mobile shell", () => {
  it("header mobile một hàng: support-label ẩn, nút không full-width riêng", () => {
    expect(css).toContain(".support-label { display: none; }");
    expect(css).not.toContain(".support-label { order: 3; width: 100%");
    // Rule cũ .header-inner .btn { flex: 1 1 auto } bị override compact.
    const slice = css.slice(css.indexOf("#170 slice 1"));
    expect(slice).toContain(".header-inner { flex-wrap: nowrap;");
    expect(slice).toContain("flex: 0 0 auto;");
    expect(slice).toContain("min-height: var(--touch-target);");
  });

  it("thanh bước 4 pill vừa màn hình, không cuộn ngang cắt bước 3/4", () => {
    expect(css).toContain("grid-template-columns: repeat(4, minmax(0, 1fr));");
    expect(app).toContain('"Tìm chuyến", "Chuyến & gói", "Hành khách", "Giữ chỗ"');
    expect(app).toContain('className="step-label"');
  });

  it("không dính chữ: khoảng trắng nằm trong một text node", () => {
    expect(app).toContain("{`Hành khách (${total} khách)`}");
    expect(app).toContain("{`Điều khoản phiên bản ${config.termsVersion}`}");
    expect(app).not.toContain("Hành khách ({total} khách)");
    expect(app).not.toContain("phiên bản {config.termsVersion}");
    expect(app).not.toContain("phiên bản {p.config.termsVersion}");
  });

  it("ô ngày căn trái cả pseudo-element iOS (kiểm chứng lại #168)", () => {
    expect(css).toContain('input[type="date"]::-webkit-date-and-time-value { text-align: left; }');
    expect(css).toContain('input[type="date"]::-webkit-datetime-edit { text-align: left; }');
  });

  it("tải lần đầu có skeleton brand-free, tôn trọng reduced-motion", () => {
    expect(indexHtml).toContain('class="app-boot" role="status" aria-label="Đang tải trang"');
    expect(indexHtml).toContain("prefers-reduced-motion: no-preference");
    expect(indexHtml).not.toContain("Muse Travel");
  });

  it("logo vùng chạm >=44px, không double-tap zoom, logic demo giữ nguyên", () => {
    const slice = css.slice(css.indexOf("#170 slice 1"));
    expect(slice).toContain("min-width: var(--touch-target); min-height: var(--touch-target);");
    expect(slice).toContain("touch-action: manipulation;");
    expect(app).toContain("registerLogoClick(logoClicks.current, Date.now())");
  });
});
