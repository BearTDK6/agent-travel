import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #170 slice 14: màn Bàn hỗ trợ mobile app-like. Source assertions
 *  (suite không có browser), cùng phong cách các slice trước; đo
 *  layout thật do QA độc lập kiểm chứng viewport. */
const support = readFileSync(new URL("../src/SupportScreen.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const slice = css.slice(css.indexOf("#170 slice 14"));

describe("#170 slice 14 support screen mobile", () => {
  it("hàng chờ chip cuộn ngang một hàng, nút pill >=44px", () => {
    expect(slice).toContain("@media (max-width: 767px)");
    expect(slice).toContain(".support-queues {");
    expect(slice).toContain("flex-wrap: nowrap; overflow-x: auto;");
    expect(slice).toContain("border-radius: var(--radius-pill); padding: 8px 16px;");
    expect(support).toContain('className="support-queues"');
    expect(support).toContain('aria-label="Hàng chờ vận hành"');
  });

  it("bộ lọc + ghi chú/hoàn control lớn, chữ 16px chống zoom iOS", () => {
    expect(slice).toContain(".support-filters .field input, .support-filters .field select {");
    expect(slice).toContain("#support-token { min-height: 56px; font-size: 16px; }");
    expect(slice).toContain("#support-note { min-height: 96px; font-size: 16px; }");
    expect(slice).toContain(".support-ops-form .btn { width: 100%; min-height: 52px; }");
    expect(support).toContain('id="support-note"');
  });

  it("thẻ ca lớn dễ chạm, mã nổi bật, badge không cắt", () => {
    expect(slice).toContain(".support-case {");
    expect(slice).toContain("border-radius: 16px; padding: 14px; gap: 4px; min-height: 64px;");
    expect(slice).toContain(".support-case-head strong { font-size: 17px;");
    expect(slice).toContain(".support-case .badge { white-space: nowrap; }");
    expect(support).toContain('"support-case active"');
  });

  it("chi tiết ca facts thẻ 2 cột không cắt mã/tiền, timeline dọc", () => {
    expect(slice).toContain(".support-grid .order-facts { grid-template-columns: 1fr 1fr; gap: 10px; }");
    expect(slice).toContain("overflow-wrap: anywhere; word-break: normal; line-height: 1.4;");
    expect(slice).not.toContain("text-overflow: ellipsis");
    expect(slice).toContain(".support-timeline li::before {");
    expect(slice).toContain(".support-timeline li:not(:last-child)::after {");
    expect(support).toContain('className="support-timeline"');
  });

  it("nút hành động chi tiết wrap hàng >=52px, reduced-motion tắt nhấn", () => {
    expect(slice).toContain(".support-grid .modal-actions { flex-direction: row;");
    expect(slice).toContain("flex: 1 1 140px; width: auto; min-height: 52px;");
    expect(slice).toContain("@media (prefers-reduced-motion: reduce)");
    expect(slice).toContain(".support-case:active:not(:disabled) { transform: none; }");
  });
});
