/**
 * #329: API nextStep when money was recorded through our own
 * gateway (confirmation stage past awaiting-payment). The
 * provider-QR branch (#171) does not cover this rail, so a paid
 * HELD order still read "chưa thu tiền — thanh toán trước hạn".
 */
import { describe, expect, it } from "vitest";
import { orderPresentation } from "../src/domain.js";

describe("#329 gateway-recorded payment nextStep", () => {
  it("payment-received/ticketing never reads as unpaid", () => {
    for (const stage of ["payment-received", "ticketing"]) {
      const { nextStep, actions } = orderPresentation("HELD", {
        confirmationStage: stage,
      });
      expect(nextStep, stage).toContain("Đã ghi nhận thanh toán");
      expect(nextStep, stage).toContain("không thanh toán lại");
      expect(nextStep, stage).not.toContain("chưa thu tiền");
      expect(nextStep, stage).not.toContain("thanh toán trước hạn");
      expect(actions, stage).toEqual([]);
    }
  });

  it("refund/late stages are support-owned, never pay again", () => {
    for (const stage of [
      "refund-processing", "refunded", "late-payment-support",
    ]) {
      const { nextStep, actions } = orderPresentation("HELD", {
        confirmationStage: stage, priceMismatch: true,
      });
      expect(nextStep, stage).toContain("đã được ghi nhận");
      expect(nextStep, stage).toContain("KHÔNG thanh toán lại");
      expect(nextStep, stage).not.toContain("chưa thu tiền");
      // #395: fully refunded may also search/book anew.
      expect(actions, stage).toEqual(stage === "refunded"
        ? ["SEARCH_AGAIN", "CONTACT_SUPPORT"] : ["CONTACT_SUPPORT"]);
    }
  });

  it("awaiting-payment and ticketed keep their wording", () => {
    expect(orderPresentation("HELD", {
      confirmationStage: "awaiting-payment",
    }).nextStep).toContain("chưa thu tiền");
    expect(orderPresentation("TICKETED", {
      confirmationStage: "ticketed",
    }).nextStep).toContain("Vé đã được xuất");
    expect(orderPresentation("HELD", {}).nextStep)
      .toContain("chưa thu tiền");
  });
});
