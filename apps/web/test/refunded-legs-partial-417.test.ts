import { describe, expect, it } from "vitest";
import { recordedRefundLegsCodeNote } from "../src/logic.js";

/** #417: the per-leg code note (#389) under a partial recorded
 *  refund must warn not to fly on the printed codes yet, like the
 *  Retrieve note (#415), ticketed banner (#413) and itinerary
 *  (#411) — the pay/rebook guard alone left them reading flyable. */
describe("#417 per-leg partial-refund note warns not to fly on codes", () => {
  it("partial agency refund: not-fly warning + pay/rebook guard", () => {
    const note = recordedRefundLegsCodeNote({
      confirmation: {
        stage: "refund-processing", agencyRefundedTotalVnd: 500_000,
      },
    });
    expect(note).toContain("hoàn thủ công một phần");
    expect(note).toContain("phần còn lại");
    expect(note).toContain("chỉ để đối chiếu");
    expect(note).toContain(
      "chưa dựa vào các mã/đơn này để làm thủ tục bay");
    expect(note).toContain("chưa thanh toán thêm và không đặt lại");
    expect(note).toContain("bộ phận hỗ trợ xác nhận");
  });

  it("partial gateway refund: same warning, no agency claim", () => {
    const note = recordedRefundLegsCodeNote({
      confirmation: { stage: "refund-processing" },
    });
    expect(note).toContain("Một phần tiền");
    expect(note).not.toContain("agency");
    expect(note).toContain(
      "chưa dựa vào các mã/đơn này để làm thủ tục bay");
    expect(note).toContain("không đặt lại");
  });

  it("fully refunded wording unchanged (may rebook)", () => {
    const agency = recordedRefundLegsCodeNote({
      confirmation: { stage: "refunded", agencyRefundedTotalVnd: 1_940_362 },
    });
    expect(agency).toContain("không dựa vào các mã này để làm thủ tục bay");
    expect(agency).toContain("đặt chuyến mới");
    const gateway = recordedRefundLegsCodeNote({
      confirmation: { stage: "refunded", agencyRefundedTotalVnd: 0 },
    });
    expect(gateway).not.toContain("agency");
    expect(gateway).toContain("đặt chuyến mới");
  });

  it("no refund stage returns null (panel unchanged)", () => {
    expect(recordedRefundLegsCodeNote({})).toBeNull();
    expect(recordedRefundLegsCodeNote({
      confirmation: { stage: "ticketed" },
    })).toBeNull();
    expect(recordedRefundLegsCodeNote({ confirmation: null })).toBeNull();
  });
});
