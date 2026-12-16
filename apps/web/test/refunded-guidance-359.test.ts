/**
 * #359: web guidance mirrors the API nextStep — a recorded refund
 * outranks provider-paid and the ticketed fallback.
 */
import { describe, expect, it } from "vitest";
import { orderStatusGuidance } from "../src/logic.js";

const heldPaid = {
  status: "HELD", holdCode: "H1", pnr: "ABC123",
  bookedTotalPriceVnd: 1_940_362, providerPaymentStatus: "PAID",
  nextStep: "Đã ghi nhận thanh toán và giữ chỗ thành công.",
};

describe("#359 refunded guidance", () => {
  it("HELD provider-paid fully agency-refunded", () => {
    const g = orderStatusGuidance({
      ...heldPaid,
      confirmation: { stage: "refunded", agencyRefundedTotalVnd: 1_940_362 },
    });
    expect(g.label).toContain("Agency đã ghi nhận hoàn thủ công đủ");
    expect(g.nextStep).toContain("không dựa vào đơn này để làm thủ tục bay");
    expect(g.nextStep).not.toContain("Vé chưa được xuất");
    expect(g.mayPay).toBe(false);
    expect(g.doNotRebook).toBe(false); // #397 full refund may rebook
  });

  it("TICKETED refunded never reads as ticketed success", () => {
    const agency = orderStatusGuidance({
      status: "TICKETED", providerPaymentStatus: "PAID",
      confirmation: { stage: "refunded", agencyRefundedTotalVnd: 1_940_362 },
    });
    expect(agency.label).not.toContain("xuất vé thành công");
    expect(agency.nextStep).toContain("hoàn thủ công đủ");
    const gateway = orderStatusGuidance({
      status: "TICKETED",
      confirmation: { stage: "refunded", agencyRefundedTotalVnd: 0 },
    });
    expect(gateway.label).toBe("Đã ghi nhận hoàn tiền đầy đủ");
    expect(gateway.nextStep).not.toContain("Agency");
    expect(gateway.mayPay).toBe(false);
  });

  it("partial agency refund keeps the remainder manual", () => {
    const g = orderStatusGuidance({
      ...heldPaid,
      confirmation: {
        stage: "refund-processing", agencyRefundedTotalVnd: 900_000,
      },
    });
    expect(g.label).toContain("hoàn thủ công một phần");
    expect(g.nextStep).toContain("không cam kết trước số tiền/thời gian hoàn");
    expect(g.mayPay).toBe(false);
  });

  it("gateway refund-processing keeps support-owned wording", () => {
    const g = orderStatusGuidance({
      ...heldPaid, providerPaymentStatus: null,
      confirmation: { stage: "refund-processing", agencyRefundedTotalVnd: 0 },
    });
    expect(g.label).toContain("chờ hỗ trợ đối soát");
    expect(g.nextStep).not.toContain("Agency");
  });

  it("non-refund stages keep prior guidance", () => {
    const g = orderStatusGuidance({
      ...heldPaid, confirmation: { stage: "payment-received" },
    });
    expect(g.label).toContain("đang chờ xuất vé");
    const t = orderStatusGuidance({
      status: "TICKETED", confirmation: { stage: "ticketed" },
    });
    expect(t.label).toContain("Đã xuất vé thành công");
  });
});
