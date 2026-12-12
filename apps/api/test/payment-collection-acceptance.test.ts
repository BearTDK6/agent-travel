/**
 * OTA-063 (#64) — Collection & refund acceptance v1.0 (fake/mock),
 * approved under PO delegation. Locks
 * docs/payment-collection-acceptance.md: approval record, sample
 * collection/refund runs, per-amount traceability to a masked
 * document or an owned case, SLA + separation of duties, and the
 * external limits that keep real collection off. If the acceptance
 * changes, doc + this file change together.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const doc = readFileSync(
  new URL("../../../docs/payment-collection-acceptance.md", import.meta.url),
  "utf8",
);

describe("OTA-063 collection & refund acceptance (docs/payment-collection-acceptance.md)", () => {
  it("approval record is honest about PO delegation", () => {
    expect(doc).toContain("BIÊN BẢN NGHIỆM THU v1.0 theo ủy quyền PO");
    expect(doc).toContain("không phải chữ ký duyệt trực tiếp của PO");
    expect(doc).toContain("hoàn thiện theo plan");
    expect(doc).toContain("OTA-051 (#52)");
    expect(doc).toContain("OTA-055");
  });

  it("sample collection run covers IPN, lost-IPN query and late payment", () => {
    expect(doc).toContain("snapshot phía server");
    expect(doc).toContain("OPEN → PAID/FAILED");
    expect(doc).toContain("payment-reconciliation");
    expect(doc).toContain("LATE_PAID");
    expect(doc).toContain("không tự xuất vé, không tự giữ tiền");
  });

  it("sample refund run is evidence-bound and record-only", () => {
    expect(doc).toContain("payment-refunds");
    expect(doc).toContain("không vượt số đã trả");
    expect(doc).toContain("PAYMENT_REFUND_EXCEEDS_PAID");
    expect(doc).toContain("evidenceRef");
    expect(doc).toContain("recordedOnly:true");
    expect(doc).toContain("IDEMPOTENCY_CONFLICT");
  });

  it("every amount traces to a masked document or an owned case", () => {
    expect(doc).toContain("Truy vết từng khoản thu");
    expect(doc).toContain("chứng từ vé đã xác minh");
    expect(doc).toContain("sha256 + 4 ký tự cuối");
    expect(doc).toContain("ca hỗ trợ chưa gán");
    expect(doc).toContain("REC-*");
    expect(doc).toContain("ownerRole");
    expect(doc).toContain("không đóng kỳ");
    expect(doc).toContain("refundEvidenceRef");
  });

  it("SLA and separation of duties are confirmed without invented people", () => {
    expect(doc).toContain("08:00–22:00");
    expect(doc).toContain("nhận ca ≤ 15 phút");
    expect(doc).toContain("SystemConfig");
    expect(doc).toContain("không bịa tên");
    expect(doc).toContain("support_lead");
    expect(doc).toContain("403 SUPPORT_FORBIDDEN");
    expect(doc).toContain("audit `DENIED`");
    expect(doc).not.toMatch(/\b0\d{9}\b/);
  });

  it("stop-sales flags stay server-side fail-closed", () => {
    expect(doc).toContain("fail-closed");
    expect(doc).toContain("HOLD_NOT_ACCEPTING");
    expect(doc).toContain("PAYMENT_NOT_ACCEPTING");
    expect(doc).toContain("TICKETING_NOT_ACCEPTING");
  });

  it("external limits keep real collection off until sandbox QA", () => {
    expect(doc).toContain("Giới hạn chờ đối tác");
    expect(doc).toContain("không mở thu tiền thật");
    expect(doc).toContain("OTA-002 (#3)");
    expect(doc).toContain("OTA-001 (#2)");
    expect(doc).toContain("capability guard OTA-045");
    expect(doc).toContain(
      "không thu tiền thật, không hoàn tiền thật, không xuất vé thật",
    );
    expect(doc).toContain("sandbox thật trước pilot bán thật");
  });
});
