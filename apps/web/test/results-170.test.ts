import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SORT_OPTIONS } from "../src/logic.js";

/** #170 slice 5: màn kết quả app-like trên mobile — chip sắp xếp
 *  cuộn ngang + card quét nhanh. Source assertions (suite không có
 *  browser), cùng phong cách các slice trước; đo layout thật do QA
 *  độc lập kiểm chứng viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 5"));

describe("#170 slice 5 sort chips mobile", () => {
  it("SORT_OPTIONS khớp đúng SortMode hiện có, không mode mới", () => {
    expect(SORT_OPTIONS).toEqual([
      { id: "price", label: "Giá thấp nhất" },
      { id: "departure", label: "Giờ bay sớm nhất" },
      { id: "duration", label: "Thời lượng ngắn nhất" },
    ]);
  });

  it("chip và select dùng chung SORT_OPTIONS + cùng state sort", () => {
    expect(app).toContain('className="sort-chips" role="group" aria-label="Sắp xếp chuyến bay"');
    expect(app).toContain("aria-pressed={sort === o.id}");
    expect(app).toContain("onClick={() => setSort(o.id)}");
    expect(app).toContain('<option key={o.id} value={o.id}>{o.label}</option>');
    // Không còn nhãn sắp xếp hard-code trùng lặp trong JSX.
    expect(app).not.toContain('<option value="price">');
  });

  it("chỉ hiện <=640px, cuộn ngang trong hàng, chạm >=44px", () => {
    expect(css).toContain(".sort-chips { display: none; }");
    expect(slice).toContain("@media (max-width: 640px)");
    expect(slice).toContain("overflow-x: auto;");
    expect(slice).toContain("flex: 0 0 auto; white-space: nowrap;");
    expect(slice).toContain("min-height: var(--touch-target);");
    expect(slice).toContain("touch-action: manipulation;");
  });

  it("mobile ẩn select+label trong drawer, desktop giữ select", () => {
    expect(app).toContain('className="filter-group sort-group"');
    expect(slice).toContain(".sort-group > label, .sort-group select { display: none; }");
    // Nút xóa bộ lọc cùng nhóm không bị ẩn theo.
    expect(slice).not.toContain(".sort-group { display: none; }");
  });
});

describe("#170 slice 5 card chuyến bay quét nhanh", () => {
  it("nhãn bay thẳng/điểm dừng có class pill phân biệt", () => {
    expect(app).toContain('leg.stops === 0 ? "stops direct" : "stops connecting"');
    expect(slice).toContain(".stops.direct { background: var(--success-bg);");
    expect(slice).toContain(".stops.connecting { background: var(--warning-bg);");
    expect(slice).toContain("white-space: nowrap;");
  });

  it("giờ đi/đến + giá to hơn ở mobile, số tiền không ngắt giữa", () => {
    expect(slice).toContain(".times > div > strong { font-size: 24px;");
    expect(slice).toContain(".package-price strong {");
    expect(slice).toContain("font-size: 24px; white-space: nowrap; overflow-wrap: normal;");
  });
});
