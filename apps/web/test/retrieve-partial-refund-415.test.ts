import { describe, expect, it } from "vitest";
import { retrieveComparisonRefundNote } from "../src/logic.js";

/** #415: the Retrieve panel prints each leg's PNR/hold code, so a
 *  partial recorded refund must warn not to fly on them yet —
 *  the pay/rebook guard alone (#385) left them reading as live. */
describe("#415 retrieve note warns not to fly on partial refund", () => {
  it("partial agency refund: codes reference-only, guard kept", () => {
    const note = retrieveComparisonRefundNote({
      confirmation: {
        stage: "refund-processing", agencyRefundedTotalVnd: 500_000,
      },
    });
    expect(note).toContain("hoàn thủ công một phần");
    expect(note).toContain("phần còn lại");
    expect(note).toContain("PNR/mã giữ chỗ ở trên chỉ để đối chiếu");
    expect(note).toContain(
      "chưa dựa vào các mã/đơn này để làm thủ tục bay");
    expect(note).toContain("chưa thanh toán thêm");
    expect(note).toContain("không đặt lại");
    expect(note).toContain("bộ phận hỗ trợ xác nhận");
    expect(note).not.toContain("đặt chuyến mới");
    expect(note).not.toContain("đặt chuyến khác");
  });

  it("partial gateway refund: same warning, no agency claim", () => {
    const note = retrieveComparisonRefundNote({
      confirmation: { stage: "refund-processing" },
    });
    expect(note).toContain("Một phần tiền");
    expect(note).not.toContain("agency");
    expect(note).not.toContain("Agency");
    expect(note).toContain(
      "chưa dựa vào các mã/đơn này để làm thủ tục bay");
    expect(note).toContain("không đặt lại");
    expect(note).not.toContain("đặt chuyến mới");
  });

  it("fully refunded wording unchanged (rebook still allowed)", () => {
    const agency = retrieveComparisonRefundNote({
      confirmation: { stage: "refunded", agencyRefundedTotalVnd: 500_000 },
    });
    expect(agency).toContain("không dựa vào đơn này để làm thủ tục bay");
    expect(agency).toContain("đặt chuyến khác");
    expect(agency).not.toContain("không đặt lại");
    const gateway = retrieveComparisonRefundNote({
      confirmation: { stage: "refunded", agencyRefundedTotalVnd: 0 },
    });
    expect(gateway).not.toContain("Agency");
    expect(gateway).toContain("đặt chuyến khác");
  });

  it("no refund stage returns null (prior note unchanged)", () => {
    expect(retrieveComparisonRefundNote({})).toBeNull();
    expect(retrieveComparisonRefundNote({
      confirmation: { stage: "ticketed" },
    })).toBeNull();
    expect(retrieveComparisonRefundNote({
      confirmation: null,
    })).toBeNull();
  });
});
