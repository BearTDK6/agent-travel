/**
 * #445 (OTA-171): the OTP lookup payment line (facts row + read-only
 * payment box, #377) must carry the same recorded-refund guard as
 * the banner (#413/#437), lookup footer (#419) and PNR note (#435):
 * partial warns not to fly on the codes/order yet and not to
 * rebook; full warns not to fly on them and allows a new trip.
 * Channel stays true; recorded is not banked.
 */
import { describe, expect, it } from "vitest";
import { lookupPaymentWording } from "../src/logic.js";

describe("#445 lookup payment wording recorded-refund guard", () => {
  it("partial agency refund: not-yet guard, no new-trip invite", () => {
    const w = lookupPaymentWording({
      providerPaymentStatus: "DONE",
      confirmation: {
        stage: "refund-processing", agencyRefundedTotalVnd: 900_000,
      },
    });
    expect(w).toContain("hoàn thủ công một phần");
    expect(w).toContain("không thanh toán lại");
    expect(w).toContain(
      "chưa dựa vào các mã/đơn này để làm thủ tục bay");
    expect(w).toContain("chưa đặt lại cho tới khi bộ phận hỗ trợ xác nhận");
    expect(w).not.toContain("đặt chuyến mới");
  });

  it("partial gateway refund: same guard, never claims agency", () => {
    const w = lookupPaymentWording({
      confirmation: { stage: "refund-processing" },
    });
    expect(w).toContain("hoàn một phần");
    expect(w).toContain(
      "chưa dựa vào các mã/đơn này để làm thủ tục bay");
    expect(w).toContain("chưa đặt lại");
    expect(w).not.toContain("đặt chuyến mới");
    expect(w).not.toContain("Agency");
    expect(w).not.toContain("agency");
  });

  it("full refund (both rails): not to fly, new trip allowed", () => {
    for (const agencyRefundedTotalVnd of [undefined, 1_940_362]) {
      const w = lookupPaymentWording({
        confirmation: { stage: "refunded", agencyRefundedTotalVnd },
      });
      expect(w).toContain("không thanh toán lại cho đơn này");
      expect(w).toContain(
        "không dựa vào các mã/đơn này để làm thủ tục bay");
      expect(w).toContain("bạn có thể đặt chuyến mới");
      expect(w).not.toContain("đã về tài khoản");
      if (!agencyRefundedTotalVnd) {
        expect(w).not.toContain("Agency");
        expect(w).not.toContain("agency");
      }
    }
  });

  it("non-refund wording and null case are unchanged", () => {
    expect(lookupPaymentWording({
      confirmation: { stage: "payment-received" },
    })).toBe("Đã ghi nhận thanh toán — vui lòng không thanh toán " +
      "lại cho đơn này");
    expect(lookupPaymentWording({ providerPaymentStatus: "DONE" }))
      .toContain("Đã ghi nhận thanh toán qua hãng/agency");
    expect(lookupPaymentWording({})).toBeNull();
  });
});
