import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 4: thanh tổng tiền + CTA sticky ở checkout mobile.
 *  Source assertions (suite không có browser), cùng phong cách các
 *  slice trước; đo layout thật do QA độc lập kiểm chứng viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 4"));

describe("#170 slice 4 checkout sticky bar", () => {
  it("hiện tổng quote cho số khách, không tự tính giá", () => {
    expect(app).toContain('className="checkout-sticky"');
    expect(app).toContain("Tổng cho ${totalPassengers(p.counts)} khách");
    expect(app).toContain("<strong>{formatVnd(p.quote.totalPriceVnd)}</strong>");
  });

  it("CTA dùng lại đúng handler/disabled, không bỏ qua tick đồng ý", () => {
    expect(app).toContain('disabled={submitting} onClick={goReview}');
    expect(app).toContain(
      "disabled={submitting || !consentValid || !holdSales.enabled} onClick={hold}",
    );
    expect(app).toContain('"Giữ chỗ ngay" : "Chưa mở bán giữ chỗ"');
  });

  it("render ở cả phase form lẫn review", () => {
    expect(app.split("{stickyBar}").length - 1).toBe(2);
  });

  it("chỉ hiện mobile, safe-area, chạm >=44px, chừa chỗ đáy", () => {
    expect(css).toContain(".checkout-sticky { display: none; }");
    expect(slice).toContain("@media (max-width: 640px)");
    expect(slice).toContain("env(safe-area-inset-bottom)");
    expect(slice).toContain("min-height: 52px;");
    expect(slice).toContain("touch-action: manipulation;");
    expect(slice).toContain(
      "padding-bottom: calc(96px + env(safe-area-inset-bottom));",
    );
  });
});
