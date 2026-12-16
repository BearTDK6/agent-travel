/**
 * #359: a recorded refund (manual agency #349 or gateway) must
 * outrank provider-paid / TICKETED wording in the customer
 * nextStep — a fully refunded order must not read as ticket
 * issuing or ticketed, nor invite a second refund request.
 */
import { describe, expect, it } from "vitest";
import { orderPresentation } from "../src/domain.js";

describe("#359 refunded nextStep", () => {
  it("HELD+PNR provider-paid fully agency-refunded", () => {
    const { nextStep, actions } = orderPresentation("HELD", {
      providerPaid: true, providerPaymentRecorded: true,
      confirmationStage: "refunded", agencyRefundedTotalVnd: 1_940_362,
    });
    expect(nextStep).toContain("Agency đã ghi nhận hoàn thủ công đủ");
    expect(nextStep).toContain("KHÔNG thanh toán lại");
    expect(nextStep).toContain("không dựa vào đơn này để làm thủ tục bay");
    expect(nextStep).not.toContain("Vé đang được xử lý xuất");
    // #395: fully refunded may book a new trip.
    expect(actions).toEqual(["SEARCH_AGAIN", "CONTACT_SUPPORT"]);
  });

  it("unheld provider-paid fully agency-refunded drops the invite", () => {
    const { nextStep } = orderPresentation("AWAITING_PAYMENT", {
      providerPaymentRecorded: true,
      confirmationStage: "refunded", agencyRefundedTotalVnd: 900_000,
    });
    expect(nextStep).toContain("hoàn thủ công đủ");
    expect(nextStep).not.toContain("nếu cần hủy/hoàn");
  });

  it("TICKETED refunded never reads as a usable ticket", () => {
    for (const agencyRefundedTotalVnd of [1_940_362, 0]) {
      const { nextStep } = orderPresentation("TICKETED", {
        providerPaymentRecorded: agencyRefundedTotalVnd > 0,
        confirmationStage: "refunded", agencyRefundedTotalVnd,
      });
      expect(nextStep).not.toContain("Vé đã được xuất thành công");
      expect(nextStep).toContain("không dựa vào đơn này để làm thủ tục bay");
    }
    // Gateway money never claims the agency refunded it.
    expect(orderPresentation("TICKETED", {
      confirmationStage: "refunded", agencyRefundedTotalVnd: 0,
    }).nextStep).not.toContain("Agency");
  });

  it("partial agency refund keeps the remainder manual", () => {
    const { nextStep, actions } = orderPresentation("HELD", {
      providerPaid: true, providerPaymentRecorded: true,
      confirmationStage: "refund-processing",
      agencyRefundedTotalVnd: 900_000,
    });
    expect(nextStep).toContain("hoàn thủ công một phần");
    expect(nextStep).toContain("không cam kết trước số tiền/thời gian hoàn");
    expect(nextStep).not.toContain("Vé đang được xử lý xuất");
    expect(actions).toEqual(["CONTACT_SUPPORT"]);
  });

  it("gateway refund-processing names the partial refund, no agency claim", () => {
    const { nextStep } = orderPresentation("HELD", {
      confirmationStage: "refund-processing", agencyRefundedTotalVnd: 0,
    });
    // #441: names the recorded partial refund like the web banner.
    expect(nextStep).toContain("Một phần tiền của đơn này đã được ghi nhận hoàn");
    expect(nextStep).not.toContain("đối soát/xử lý hoàn");
    expect(nextStep).not.toContain("Agency");
  });

  it("non-refund stages keep prior wording", () => {
    expect(orderPresentation("HELD", {
      providerPaid: true, providerPaymentRecorded: true,
      confirmationStage: "payment-received",
    }).nextStep).toContain("Vé đang được xử lý xuất");
    expect(orderPresentation("TICKETED", {
      confirmationStage: "ticketed",
    }).nextStep).toContain("Vé đã được xuất thành công");
  });
});
