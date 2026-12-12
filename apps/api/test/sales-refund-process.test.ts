/**
 * OTA-051 (#52) — Sales & refund process v1.0, approved under PO
 * delegation. Locks docs/sales-refund-process.md: approval record,
 * shift owners, late-payment handling, reconciliation template,
 * stop-sales rules and the external limits that keep real collection
 * off. If the process changes, doc + this file change together.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const doc = readFileSync(
  new URL("../../../docs/sales-refund-process.md", import.meta.url),
  "utf8",
);

describe("OTA-051 sales & refund process (docs/sales-refund-process.md)", () => {
  it("approval record is honest about PO delegation", () => {
    expect(doc).toContain("BẢN CHỐT v1.0 theo ủy quyền PO");
    expect(doc).toContain("không phải chữ ký duyệt trực tiếp của PO");
    expect(doc).toContain("hoàn thiện theo plan");
    expect(doc).toContain("OTA-038");
    expect(doc).toContain("OTA-045");
  });

  it("shift owners are roles, no invented people or phone numbers", () => {
    expect(doc).toContain("support_lead");
    expect(doc).toContain("Trực chính");
    expect(doc).toContain("Không bịa tên người hay số điện thoại trực");
    expect(doc).toContain("08:00–22:00");
    expect(doc).toContain("SystemConfig");
    expect(doc).not.toMatch(/\b0\d{9}\b/);
  });

  it("late payment goes to a support case, never auto-ticketed", () => {
    expect(doc).toContain("LATE_PAID");
    expect(doc).toContain("mở ca hỗ trợ chưa gán");
    expect(doc).toContain("Không tự xuất vé, không tự giữ tiền");
    expect(doc).toContain("LATE_PAYMENT");
  });

  it("reconciliation template covers REC codes and owners", () => {
    expect(doc).toContain("Mẫu đối soát");
    expect(doc).toContain("REC-*");
    expect(doc).toContain("Khớp thanh toán / hoàn / phí");
    expect(doc).toContain("không đóng kỳ");
  });

  it("stop-sales rules are server-side fail-closed flags", () => {
    expect(doc).toContain("hold=false");
    expect(doc).toContain("HOLD_NOT_ACCEPTING");
    expect(doc).toContain("PAYMENT_NOT_ACCEPTING");
    expect(doc).toContain("TICKETING_NOT_ACCEPTING");
    expect(doc).toContain("fail-closed");
  });

  it("refund terms cap at paid amount and stay record-only", () => {
    expect(doc).toContain("không vượt số đã trả");
    expect(doc).toContain("PAYMENT_REFUND_EXCEEDS_PAID");
    expect(doc).toContain("recordedOnly:true");
    expect(doc).toContain("CUSTOMER_REQUEST");
    expect(doc).toContain("DUPLICATE_PAYMENT");
  });

  it("external limits keep real collection off", () => {
    expect(doc).toContain("Giới hạn chờ đối tác");
    expect(doc).toContain("không mở thu tiền");
    expect(doc).toContain("OTA-002 (#3)");
    expect(doc).toContain("capability guard OTA-045");
    expect(doc).toContain("không thu tiền thật, không xuất vé thật");
  });
});
