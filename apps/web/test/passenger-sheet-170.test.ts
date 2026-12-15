import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { cabinDisplayLabel } from "../src/logic.js";

/** #170 slice 8: hành khách + hạng ghế thành bottom-sheet ở mobile.
 *  Source assertions (suite không có browser), cùng phong cách các
 *  slice trước; đo layout thật do QA độc lập kiểm chứng viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 8"));

describe("#170 slice 8 passenger + cabin bottom-sheet", () => {
  it("nút tóm tắt mobile hiện tổng khách + hạng, desktop ẩn hẳn", () => {
    expect(app).toContain('className="pax-summary"');
    expect(app).toContain('aria-haspopup="dialog"');
    expect(app).toContain("aria-expanded={paxOpen}");
    expect(app).toContain("`${total} khách · ${cabinDisplayLabel(p.cabinClass)}`");
    expect(slice).toContain(".pax-summary, .pax-backdrop, .pax-sheet-head, .pax-cabin,");
    expect(slice).toContain(".pax-sheet-actions { display: none; }");
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain("min-height: 56px;");
  });

  it("sheet cố định đáy, bo góc trên, cuộn trong 85dvh, safe-area, tay nắm", () => {
    expect(app).toContain('paxOpen ? "passengers pax-open" : "passengers"');
    expect(slice).toContain(".passengers { display: none; }");
    expect(slice).toContain(".passengers.pax-open {");
    expect(slice).toContain("position: fixed; left: 0; right: 0; bottom: 0; z-index: 30;");
    expect(slice).toContain("max-height: 85dvh; overflow-y: auto;");
    expect(slice).toContain("border-radius: 20px 20px 0 0;");
    expect(slice).toContain("env(safe-area-inset-bottom)");
    expect(slice).toContain(".passengers.pax-open::before {");
    expect(slice).toContain("animation: pax-sheet-up .18s ease-out;");
    expect(slice).toContain("@media (prefers-reduced-motion: reduce)");
    expect(slice).toContain(".passengers.pax-open { animation: none; }");
  });

  it("backdrop chạm đóng, header + nút đóng >=44px, footer Xong sticky", () => {
    expect(app).toContain('className="pax-backdrop"');
    expect(app).toContain("onClick={closePax}");
    expect(app).toContain('className="pax-sheet-head"');
    expect(app).toContain('className="pax-sheet-close"');
    expect(slice).toContain("width: var(--touch-target); height: var(--touch-target);");
    expect(slice).toContain(".pax-sheet-actions {");
    expect(slice).toContain("position: sticky; bottom: 0;");
    expect(app).toContain("`Xong · ${total} khách · ${cabinDisplayLabel(p.cabinClass)}`");
  });

  it("khóa cuộn nền mobile, focus nút đóng, Esc đóng + trả focus tóm tắt", () => {
    expect(app).toContain('if (!paxOpen || !window.matchMedia("(max-width: 767px)").matches) return;');
    expect(app).toContain('document.body.style.overflow = "hidden"');
    expect(app).toContain("paxCloseRef.current?.focus({ preventScroll: true })");
    expect(app).toContain('if (e.key === "Escape" && paxOpen) closePax();');
    expect(app).toContain("paxSummaryRef.current?.focus();");
  });

  it("nhãn hạng không trùng chữ Hạng (QA #179)", () => {
    expect(cabinDisplayLabel("ECONOMY")).toBe("Hạng Phổ thông");
    expect(cabinDisplayLabel("BUSINESS")).toBe("Hạng Thương gia");
    expect(cabinDisplayLabel("FIRST")).toBe("Hạng nhất");
    expect(app).not.toContain("Hạng ${CABIN_LABELS");
  });

  it("Counter + logic khách giữ nguyên, hạng ghế radio dùng chung state", () => {
    expect(app).toContain('label="Người lớn"');
    expect(app).toContain("infants: Math.min(p.counts.infants, v)");
    expect(app).toContain("max={Math.min(8, 9 - p.counts.adults - p.counts.infants)}");
    expect(app).toContain("max={Math.min(p.counts.adults, 9 - p.counts.adults - p.counts.children)}");
    expect(app).toContain('className="pax-cabin" role="radiogroup" aria-label="Hạng ghế"');
    expect(app).toContain('name="cabin-sheet"');
    expect(app).toContain("onChange={() => p.setCabinClass(o.id)}");
    // Desktop select hạng ghế giữ nguyên, mobile ẩn để tránh trùng.
    expect(app).toContain('className="field cabin-field"');
    expect(app).toContain('<select id="cabin" value={p.cabinClass}');
    expect(slice).toContain(".cabin-field { display: none; }");
    expect(slice).toContain("min-height: 52px;");
  });
});
