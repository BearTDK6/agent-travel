/**
 * #377: lookup (OTP) facts row + read-only payment box follow a
 * recorded refund — #363 only fixed the banners/guidance, so a
 * refunded traveller still read "Đã ghi nhận thanh toán qua
 * hãng/agency" in the lookup payment surfaces.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { lookupPaymentWording } from "../src/logic.js";

describe("#377 lookup payment wording follows recorded refund", () => {
  it("fully agency-refunded reads manual agency refund, not paid", () => {
    const w = lookupPaymentWording({
      providerPaymentStatus: "DONE",
      confirmation: { stage: "refunded", agencyRefundedTotalVnd: 1_940_362 },
    });
    expect(w).toContain("Agency đã ghi nhận hoàn thủ công đủ");
    expect(w).toContain("không thanh toán lại");
    expect(w).not.toContain("Đã ghi nhận thanh toán qua hãng/agency");
  });

  it("partially agency-refunded reads partial manual refund", () => {
    const w = lookupPaymentWording({
      providerPaymentStatus: "DONE",
      confirmation: {
        stage: "refund-processing", agencyRefundedTotalVnd: 900_000,
      },
    });
    expect(w).toContain("hoàn thủ công một phần");
    expect(w).not.toContain("Đã ghi nhận thanh toán qua hãng/agency");
  });

  it("gateway refund never claims the agency channel", () => {
    const full = lookupPaymentWording({
      confirmation: { stage: "refunded", agencyRefundedTotalVnd: 0 },
    });
    expect(full).toContain("Đã ghi nhận hoàn tiền đầy đủ");
    expect(full).not.toContain("Agency");
    const partial = lookupPaymentWording({
      confirmation: { stage: "refund-processing" },
    });
    expect(partial).toContain("chờ hỗ trợ đối soát");
    expect(partial).not.toContain("Agency");
  });

  it("non-refund recorded money keeps prior wording", () => {
    expect(lookupPaymentWording({ providerPaymentStatus: "DONE" }))
      .toContain("Đã ghi nhận thanh toán qua hãng/agency");
    expect(lookupPaymentWording({
      confirmation: { stage: "payment-received" },
    })).toBe("Đã ghi nhận thanh toán — vui lòng không thanh toán " +
      "lại cho đơn này");
  });

  it("no recorded money returns null (deadline branch stays)", () => {
    expect(lookupPaymentWording({})).toBeNull();
    expect(lookupPaymentWording({
      confirmation: { stage: "awaiting-payment" },
    })).toBeNull();
    expect(lookupPaymentWording({ providerPaymentStatus: "PENDING" }))
      .toBeNull();
  });

  it("lookup facts and payment box consume the helper", () => {
    const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
    expect(app).toContain("{lookupPaymentWording(order) ? (");
    expect(app).toContain("<dd>{lookupPaymentWording(order)}</dd>");
    expect(app).toContain("<p>{lookupPaymentWording(order)}.</p>");
    // A PAID gateway session must not outrank a recorded refund.
    expect(app).toContain("recordedRefundBanner(order) ||");
  });
});
