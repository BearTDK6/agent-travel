/**
 * OTA-075 (#76) — Pilot decision & post-pilot review v1.0, approved
 * under PO delegation. Locks docs/pilot-decision.md: internal limited
 * pilot only, per-order reconciliation before traffic increases,
 * role-based roster/SLA, stop criteria + kill-switch order, sanitized
 * end-of-shift record and the external gates that keep real sales off.
 * If the decision changes, doc + this file change together.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const doc = readFileSync(
  new URL("../../../docs/pilot-decision.md", import.meta.url),
  "utf8",
);

describe("OTA-075 pilot decision (docs/pilot-decision.md)", () => {
  it("approval record is honest about PO delegation", () => {
    expect(doc).toContain("KHUYẾN NGHỊ PILOT v1.0 theo ủy quyền PO");
    expect(doc).toContain("không phải chữ");
    expect(doc).toContain("hoàn thiện theo plan");
    expect(doc).toContain("không mở quyền đặt vé thật");
    expect(doc).toContain("OTA-045");
  });

  it("only the internal limited pilot is approved, real sales are not", () => {
    expect(doc).toContain("pilot nội bộ có giới hạn");
    expect(doc).toContain("Chưa duyệt pilot bán thật");
    expect(doc).toContain("FakeFlightProvider");
    expect(doc).toContain("recordedOnly:true");
  });

  it("dependencies OTA-063/073/074 are recorded as accepted", () => {
    expect(doc).toContain("OTA-063");
    expect(doc).toContain("OTA-073");
    expect(doc).toContain("OTA-074");
  });

  it("scope stays within the approved OTA-001 routes and catalog", () => {
    expect(doc).toContain("HAN→SGN");
    expect(doc).toContain("HAN↔DAD");
    expect(doc).toContain("VN, VJ, QH, VU, BL");
    expect(doc).toContain("ADT, CHD, INF");
    expect(doc).toContain("SQH");
    expect(doc).toContain("GET /api/v1/system-config");
    expect(doc).toContain("Không hard-code thương hiệu/phí/kênh hỗ trợ");
  });

  it("order caps rise only after per-order reconciliation matches", () => {
    expect(doc).toContain("10 đơn đầu tiên");
    expect(doc).toContain("20 đơn/ngày");
    expect(doc).toContain("50 đơn/ngày");
    expect(doc).toContain("Đối soát từng đơn trước khi tăng lưu lượng");
    expect(doc).toContain("REC-*");
    expect(doc).toContain("không đóng kỳ, không tăng trần");
    expect(doc).toContain("hold=false");
  });

  it("roster is role-based with OTA-038 SLA, no invented people", () => {
    expect(doc).toContain("08:00–22:00");
    expect(doc).toContain("support_lead");
    expect(doc).toContain("OTA-038");
    expect(doc).toContain("không bịa người/số trực");
    expect(doc).not.toMatch(/\b0\d{9}\b/);
  });

  it("stop criteria and kill-switch order match OTA-074", () => {
    expect(doc).toContain("Tiêu chí dừng pilot");
    expect(doc).toContain("UNKNOWN");
    expect(doc).toContain("WORKER_DOWN");
    expect(doc).toContain("`payment` → `ticketing` →");
    expect(doc).toContain("bắt đầu từ trần P0");
  });

  it("end-of-shift record template is sanitized", () => {
    expect(doc).toContain("Biên bản cuối ca");
    expect(doc).toContain("không PNR/OTP");
    expect(doc).toContain("Bàn giao");
  });

  it("external gates stay open before any real-sales pilot", () => {
    expect(doc).toContain("OTA-002 (#3)");
    expect(doc).toContain("#98");
    expect(doc).toContain("docker compose up");
    expect(doc).toContain("PAYMENT_TICKETING_CAPABILITY=verified");
    expect(doc).toContain("không tự");
  });

  it("post-pilot review gates cap increases on clean reconciliation", () => {
    expect(doc).toContain("Hậu kiểm sau pilot");
    expect(doc).toContain("Tăng trần chỉ khi đối soát từng đơn khớp");
    expect(doc).toContain("quyết định mở rộng, kéo dài hay dừng pilot do Nguyen");
  });
});
