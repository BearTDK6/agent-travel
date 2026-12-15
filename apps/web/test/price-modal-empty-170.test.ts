import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 12: modal đổi giá bottom-sheet mobile + trạng thái rỗng.
 *  Source assertions (suite không có browser), cùng phong cách các
 *  slice trước; đo layout thật do QA độc lập kiểm chứng viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 12"));

describe("#170 slice 12 price modal + empty state", () => {
  it("hai trạng thái rỗng dùng card empty-state, giữ nội dung cũ", () => {
    expect(app.match(/card empty-state/g)).toHaveLength(2);
    expect(app).toContain("Không có chuyến nào cho tuyến");
    expect(app).toContain("Xóa bộ lọc, xem tất cả");
    expect(slice).toContain(".empty-state { text-align: center;");
  });

  it("mobile modal thành bottom-sheet sát đáy, safe-area, cuộn trong", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(".modal-backdrop { place-items: end stretch; padding: 0; }");
    expect(slice).toContain("border-radius: 20px 20px 0 0;");
    expect(slice).toContain("max-height: 92dvh; overflow-y: auto;");
    expect(slice).toContain("env(safe-area-inset-bottom)");
    expect(slice).toContain(".modal::before");
  });

  it("nút modal/rỗng >=52px, giá không cắt số", () => {
    expect(slice).toContain(".modal-actions .btn { width: 100%; min-height: 52px; }");
    expect(slice).toContain(".empty-state .btn { width: 100%; min-height: 52px; }");
    expect(slice).toContain("white-space: nowrap; font-variant-numeric: tabular-nums;");
  });

  it("QA #183: ghi phần tử mở modal trước khi disable nút chọn gói", () => {
    const choose = app.slice(app.indexOf("async function choosePackage"));
    expect(choose.indexOf("modalReturnFocus.current = document.activeElement"))
      .toBeLessThan(choose.indexOf("setQuoteBusy(pkg.packageId)"));
    expect(app).toContain("modalReturnFocus.current?.focus?.()");
  });

  it("giữ alertdialog + reduced-motion tắt animation", () => {
    expect(app).toContain('role="alertdialog" aria-modal="true"');
    expect(slice).toContain("@media (prefers-reduced-motion: reduce)");
    expect(slice).toContain(".modal { animation: none; }");
  });
});
