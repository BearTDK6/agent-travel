/**
 * #329: gateway-recorded money (confirmation stage past
 * awaiting-payment) must not read as unpaid in guidance — the
 * provider-QR gates alone left a paid HELD order at
 * "Đã giữ chỗ thành công / chưa thu tiền".
 */
import { describe, expect, it } from "vitest";
import {
  isRecordedPayment, orderStatusGuidance, partialBannerCheckSuffix,
  recordedPaymentStage,
} from "../src/logic.js";

const held = {
  status: "HELD", holdCode: "H1", pnr: "ABC123",
  bookedTotalPriceVnd: 1_000_000,
  nextStep: "Đã giữ chỗ thành công — chưa thu tiền và chưa có vé.",
};

describe("#329 recorded payment guidance", () => {
  it("payment-received/ticketing outrank stale unpaid wording", () => {
    for (const stage of ["payment-received", "ticketing"]) {
      const g = orderStatusGuidance({
        ...held, confirmation: { stage },
      });
      expect(g.label, stage).toContain("Đã ghi nhận thanh toán");
      expect(g.nextStep, stage).toContain("không thanh toán lại");
      expect(g.nextStep, stage).not.toContain("chưa thu tiền");
      expect(g.mayPay, stage).toBe(false);
      expect(g.doNotRebook, stage).toBe(true);
    }
  });

  it("refund/late stages read as support-owned", () => {
    for (const stage of [
      "refund-processing", "late-payment-support",
    ]) {
      const g = orderStatusGuidance({
        ...held, confirmation: { stage },
      });
      // #437: gateway partial refund names the partial refund;
      // late-payment-support keeps the reconciliation label.
      expect(g.label, stage).toContain(
        stage === "refund-processing" ? "hoàn một phần" : "chờ hỗ trợ đối soát");
      expect(g.nextStep, stage).toContain("KHÔNG thanh toán lại");
      expect(g.mayPay, stage).toBe(false);
    }
    // #359: a fully recorded refund reads as refunded, not as
    // still awaiting support reconciliation.
    const refunded = orderStatusGuidance({
      ...held, confirmation: { stage: "refunded" },
    });
    expect(refunded.label).toBe("Đã ghi nhận hoàn tiền đầy đủ");
    expect(refunded.nextStep).toContain("KHÔNG thanh toán lại");
    expect(refunded.mayPay).toBe(false);
  });

  it("awaiting-payment/ticketed/absent keep old behaviour", () => {
    expect(isRecordedPayment({
      confirmation: { stage: "awaiting-payment" },
    })).toBe(false);
    expect(recordedPaymentStage({
      confirmation: { stage: "ticketed" },
    })).toBeNull();
    expect(isRecordedPayment({})).toBe(false);
    const g = orderStatusGuidance({
      ...held, confirmation: { stage: "awaiting-payment" },
    });
    expect(g.label).toBe("Đã giữ chỗ thành công");
    expect(g.mayPay).toBe(true);
  });
});

describe("#337 partial banner check suffix", () => {
  const partial = { status: "PARTIAL", paymentBlocked: true };
  it("unpaid partial keeps the before-payment tail", () => {
    expect(partialBannerCheckSuffix(partial))
      .toBe(" trước khi thanh toán");
    expect(partialBannerCheckSuffix({
      ...partial, confirmation: { stage: "awaiting-payment" },
    })).toBe(" trước khi thanh toán");
  });
  it("recorded money on either rail drops the tail", () => {
    expect(partialBannerCheckSuffix({
      ...partial, providerPaymentStatus: "PAID",
    })).toBe("");
    for (const stage of [
      "payment-received", "ticketing", "refund-processing",
      "refunded", "late-payment-support",
    ]) {
      expect(partialBannerCheckSuffix({
        ...partial, confirmation: { stage },
      }), stage).toBe("");
    }
  });
  it("schedule/price reasons keep their own wording, paid or not", () => {
    expect(partialBannerCheckSuffix({
      ...partial, scheduleChanged: true,
      confirmation: { stage: "payment-received" },
    })).toBe(" vì giờ bay đã thay đổi");
    expect(partialBannerCheckSuffix({
      ...partial, priceMismatch: true, providerPaymentStatus: "PAID",
    })).toBe(" vì giá hãng xác nhận có chênh lệch");
    expect(partialBannerCheckSuffix({ status: "PARTIAL" })).toBe("");
  });
});
