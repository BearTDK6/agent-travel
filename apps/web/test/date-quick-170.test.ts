import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { addDaysToDateInput } from "../src/logic.js";

/** #170 slice 9: chip chọn ngày nhanh + control ngày lớn mobile.
 *  Source assertions (suite không có browser), cùng phong cách các
 *  slice trước; đo layout thật do QA độc lập kiểm chứng viewport. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 9"));

describe("#170 slice 9 date quick chips", () => {
  it("addDaysToDateInput cộng ngày qua tháng/năm, ngày không thật giữ nguyên", () => {
    expect(addDaysToDateInput("2026-12-15", 3)).toBe("2026-12-18");
    expect(addDaysToDateInput("2026-12-30", 3)).toBe("2027-01-02");
    expect(addDaysToDateInput("2028-02-28", 1)).toBe("2028-02-29");
    expect(addDaysToDateInput("2026-12-15", 0)).toBe("2026-12-15");
    expect(addDaysToDateInput("", 3)).toBe("");
    expect(addDaysToDateInput("2026-02-30", 3)).toBe("2026-02-30");
  });

  it("chip ngày đi Hôm nay/Ngày mai/+3/+7 dùng chung handler đổi ngày", () => {
    expect(app).toContain('label="Chọn nhanh ngày đi"');
    expect(app).toContain('{ label: "Hôm nay", date: dateInputValue(0) }');
    expect(app).toContain('{ label: "Ngày mai", date: dateInputValue(1) }');
    expect(app).toContain('{ label: "+3 ngày", date: dateInputValue(3) }');
    expect(app).toContain('{ label: "+7 ngày", date: dateInputValue(7) }');
    expect(app).toContain("onPick={changeDeparture}");
    // Khứ hồi vẫn tự đẩy ngày về qua adjustReturnDate như handler cũ.
    expect(app).toContain("p.setReturnDate(adjustReturnDate(date, p.returnDate))");
    expect(app).toContain("onChange={(e) => changeDeparture(e.target.value)}");
  });

  it("chip ngày về tính từ ngày đi khi khứ hồi", () => {
    expect(app).toContain('label="Chọn nhanh ngày về"');
    expect(app).toContain('{ label: "Cùng ngày đi", date: p.departureDate }');
    expect(app).toContain("addDaysToDateInput(p.departureDate, 3)");
    expect(app).toContain("addDaysToDateInput(p.departureDate, 7)");
    expect(app).toContain("onPick={p.setReturnDate}");
  });

  it("chip có aria-pressed, vùng chạm >=44px, cuộn ngang không tràn", () => {
    expect(app).toContain('className="date-quick" role="group"');
    expect(app).toContain("aria-pressed={p.value === o.date}");
    expect(slice).toContain("overflow-x: auto;");
    expect(slice).toContain("min-height: var(--touch-target);");
    expect(slice).toContain(".date-chip.active {");
    expect(slice).toContain("touch-action: manipulation;");
    expect(slice).toContain("@media (prefers-reduced-motion: reduce)");
  });

  it("ô date mobile cao >=56px chữ 16px, ô date gốc giữ min/value", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain("#dep-date, #ret-date { min-height: 56px; font-size: 16px; }");
    expect(app).toContain('<input id="dep-date" type="date" min={dateInputValue(0)}');
    expect(app).toContain('<input id="ret-date" type="date" min={p.departureDate}');
  });
});
