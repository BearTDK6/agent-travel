/**
 * #395: the API nextStep for a fully recorded refund must agree
 * with the web banner/footer (#363/#387) and worker email
 * (#361/#383): the traveller may book a new trip. Only paying
 * this order again / flying on it stay forbidden. A partial
 * refund keeps the do-not-rebook guard.
 */
import { describe, expect, it } from "vitest";
import { orderPresentation } from "../src/domain.js";

describe("#395 fully refunded nextStep allows a new booking", () => {
  it("agency rail: new trip allowed, this order stays unpayable/unflyable", () => {
    for (const status of ["HELD", "AWAITING_PAYMENT", "TICKETED"] as const) {
      const { nextStep, actions } = orderPresentation(status, {
        providerPaid: status === "HELD",
        providerPaymentRecorded: true,
        confirmationStage: "refunded",
        agencyRefundedTotalVnd: 1_940_362,
      });
      expect(nextStep).toContain("Agency đã ghi nhận hoàn thủ công đủ");
      expect(nextStep).toContain("KHÔNG thanh toán lại cho đơn này");
      expect(nextStep).toContain("không dựa vào đơn này để làm thủ tục bay");
      expect(nextStep).toContain("bạn có thể đặt chuyến mới");
      expect(nextStep).not.toContain("không đặt lại");
      expect(actions).toEqual(["SEARCH_AGAIN", "CONTACT_SUPPORT"]);
    }
  });

  it("gateway rail: same guidance, never claims the agency refunded", () => {
    const { nextStep, actions } = orderPresentation("TICKETED", {
      confirmationStage: "refunded",
      agencyRefundedTotalVnd: 0,
    });
    expect(nextStep).toContain("Khoản hoàn của đơn này đã được ghi nhận đầy đủ");
    expect(nextStep).toContain("bạn có thể đặt chuyến mới");
    expect(nextStep).not.toContain("không đặt lại");
    expect(nextStep).not.toContain("Agency");
    expect(actions).toEqual(["SEARCH_AGAIN", "CONTACT_SUPPORT"]);
  });

  it("partial refund on both rails keeps the do-not-rebook guard", () => {
    for (const agencyRefundedTotalVnd of [900_000, 0]) {
      const { nextStep, actions } = orderPresentation("HELD", {
        providerPaymentRecorded: agencyRefundedTotalVnd > 0,
        confirmationStage: "refund-processing",
        agencyRefundedTotalVnd,
      });
      expect(nextStep).toContain("không đặt lại");
      expect(nextStep).not.toContain("đặt chuyến mới");
      expect(actions).toEqual(["CONTACT_SUPPORT"]);
    }
  });

  it("non-refund stages keep prior wording and actions", () => {
    const paid = orderPresentation("HELD", {
      providerPaid: true, providerPaymentRecorded: true,
      confirmationStage: "payment-received",
    });
    expect(paid.nextStep).toContain("Vé đang được xử lý xuất");
    expect(paid.actions).toEqual([]);
    const ticketed = orderPresentation("TICKETED", {
      confirmationStage: "ticketed",
    });
    expect(ticketed.nextStep).toContain("Vé đã được xuất thành công");
    expect(ticketed.actions).toEqual([]);
  });
});
