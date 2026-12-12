/**
 * OTA-001 (#2) — Domestic scope & collection model v1.0, approved
 * under PO delegation. Locks docs/scope-collection-model.md: approval
 * record, supported/disabled scope table, collecting/ticketing/
 * invoicing roles, per-step owners and the external limits that keep
 * real collection off. If the model changes, doc + this file change
 * together.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const doc = readFileSync(
  new URL("../../../docs/scope-collection-model.md", import.meta.url),
  "utf8",
);

describe("OTA-001 scope & collection model (docs/scope-collection-model.md)", () => {
  it("approval record is honest about PO delegation", () => {
    expect(doc).toContain("BẢN CHỐT v1.0 theo ủy quyền PO");
    expect(doc).toContain("không phải chữ ký duyệt");
    expect(doc).toContain("hoàn thiện theo plan");
    expect(doc).toContain("không mở quyền đặt vé thật");
    expect(doc).toContain("OTA-045");
  });

  it("brand/fees/channels stay in SystemConfig, not hard-coded", () => {
    expect(doc).toContain("SystemConfig");
    expect(doc).toContain("GET /api/v1/system-config");
    expect(doc).toContain("Muse Travel");
    expect(doc).toContain("Không hard-code thương hiệu/phí/kênh hỗ trợ");
  });

  it("scope table decides support or disable per sample route", () => {
    expect(doc).toContain("HAN→SGN");
    expect(doc).toContain("HAN↔DAD");
    expect(doc).toContain("VN, VJ, QH, VU, BL");
    expect(doc).toContain("ADT, CHD, INF");
    expect(doc).toContain("SQH");
    expect(doc).toContain("Asia/Ho_Chi_Minh");
  });

  it("collecting, ticketing and invoicing units are roles, not invented", () => {
    expect(doc).toContain("Đơn vị thu tiền");
    expect(doc).toContain("Đơn vị xuất vé");
    expect(doc).toContain("Đơn vị xuất hóa đơn");
    expect(doc).toContain("không bịa tên công ty hay số tài khoản");
    expect(doc).not.toMatch(/\b0\d{9}\b/);
  });

  it("collection rules match pricing, late payment and refund docs", () => {
    expect(doc).toContain("OTA-026");
    expect(doc).toContain("50.000đ");
    expect(doc).toContain("LATE_PAID");
    expect(doc).toContain("recordedOnly:true");
    expect(doc).toContain("payBy=null");
  });

  it("per-step owners are named roles with SLA reference", () => {
    expect(doc).toContain("Trách nhiệm từng bước");
    expect(doc).toContain("support_lead");
    expect(doc).toContain("OTA-038");
    expect(doc).toContain("REC-*");
  });

  it("external limits stay open and capability guard stays off", () => {
    expect(doc).toContain("OTA-002 (#3)");
    expect(doc).toContain("#98");
    expect(doc).toContain("PAYMENT_TICKETING_CAPABILITY");
    expect(doc).toContain("chưa gọi book/issue thật");
  });
});
