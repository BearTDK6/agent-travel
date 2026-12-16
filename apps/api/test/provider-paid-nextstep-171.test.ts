/**
 * #171: API nextStep when the provider (Airdata QR) already recorded
 * the payment but the hold is not confirmed. The QR/payBy gates hide
 * the means to pay again; the wording must not invite it either —
 * orderPresentation used to only know providerPaid (HELD + PNR), so
 * a PAID-like AWAITING_PAYMENT / HELD-without-PNR / UNKNOWN order
 * still read "đang chờ thanh toán" / "chưa thu tiền — thanh toán
 * trước hạn" on the order and OTP lookup views (the web page
 * overrides it, API/lookup consumers do not).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { orderPresentation } from "../src/domain.js";

const UNCONFIRMED = [
  "DRAFT", "PENDING", "AWAITING_PAYMENT", "HELD", "UNKNOWN",
  "REJECTED", "SUPPORT_REVIEW", "PARTIAL", "EXPIRED",
] as const;

describe("#171 provider-paid nextStep", () => {
  it("recorded but unconfirmed: never invites paying (again)", () => {
    for (const status of UNCONFIRMED) {
      const { nextStep, actions } = orderPresentation(status, {
        providerPaymentRecorded: true,
      });
      expect(nextStep, status).toContain("đã ghi nhận thanh toán");
      expect(nextStep, status).toContain("KHÔNG thanh toán lại");
      expect(nextStep, status).toContain("chưa có vé");
      expect(nextStep, status).not.toContain("chưa thu tiền");
      expect(nextStep, status).not.toContain("đang chờ thanh toán");
      expect(nextStep, status).not.toContain("thanh toán trước hạn");
      expect(actions, status).toEqual(["CONTACT_SUPPORT"]);
    }
  });

  it("outranks price-mismatch / schedule-change wording", () => {
    for (const opts of [{ priceMismatch: true }, { scheduleChanged: true }]) {
      const { nextStep } = orderPresentation("HELD", {
        ...opts, providerPaymentRecorded: true,
      });
      expect(nextStep).toContain("KHÔNG thanh toán lại");
      expect(nextStep).not.toContain("chưa thanh toán");
    }
  });

  it("HELD + PNR (providerPaid) keeps the confirmed wording", () => {
    const { nextStep, actions } = orderPresentation("HELD", {
      providerPaid: true, providerPaymentRecorded: true,
    });
    expect(nextStep).toContain("giữ chỗ thành công");
    expect(nextStep).toContain("không thanh toán lại");
    expect(actions).toEqual([]);
  });

  it("TICKETED and unpaid wording are unchanged", () => {
    expect(orderPresentation("TICKETED", {
      providerPaymentRecorded: true,
    }).nextStep).toContain("Vé đã được xuất");
    expect(orderPresentation("HELD").nextStep).toContain("chưa thu tiền");
    expect(orderPresentation("AWAITING_PAYMENT").nextStep)
      .toContain("đang chờ thanh toán");
    expect(orderPresentation("HELD", { priceMismatch: true }).nextStep)
      .toContain("chưa thanh toán");
  });

  it("both customer views pass the recorded fact through", () => {
    const app = readFileSync(
      new URL("../src/app.ts", import.meta.url), "utf8");
    expect(app.match(
      /providerPaymentRecorded: providerPaymentRecorded\(o\)/g,
    )).toHaveLength(2);
  });
});
