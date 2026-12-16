/**
 * #397: web banner/guidance for a fully recorded refund must not
 * forbid rebooking — API nextStep (#395), email and lookup footer
 * already allow a new trip. Partial keeps the guard.
 */
import { describe, expect, it } from "vitest";
import { orderStatusGuidance, recordedRefundBanner } from "../src/logic.js";

describe("#397 fully refunded web notice/guidance", () => {
  it("agency full refund allows a new trip, still no pay/fly on this order", () => {
    const order = {
      status: "HELD", holdCode: "H1", pnr: "ABC123",
      bookedTotalPriceVnd: 1_940_362, providerPaymentStatus: "PAID",
      confirmation: { stage: "refunded", agencyRefundedTotalVnd: 1_940_362 },
    };
    const banner = recordedRefundBanner(order);
    expect(banner?.notice).toContain("Agency đã ghi nhận hoàn thủ công đủ");
    expect(banner?.notice).not.toContain("không đặt lại");
    expect(banner?.notice).toContain("đặt chuyến mới");
    expect(banner?.notice).toContain("KHÔNG thanh toán lại cho đơn này");
    expect(banner?.notice).toContain("không dựa vào đơn này để làm thủ tục bay");
    const g = orderStatusGuidance(order);
    expect(g.nextStep).toBe(banner?.notice);
    expect(g.doNotRebook).toBe(false);
    expect(g.mayPay).toBe(false);
  });

  it("gateway full refund never claims agency", () => {
    const order = {
      status: "TICKETED",
      confirmation: { stage: "refunded", agencyRefundedTotalVnd: 0 },
    };
    const banner = recordedRefundBanner(order);
    expect(banner?.notice).not.toContain("Agency");
    expect(banner?.notice).not.toContain("không đặt lại");
    expect(banner?.notice).toContain("đặt chuyến mới");
    expect(orderStatusGuidance(order).doNotRebook).toBe(false);
  });

  it("partial refund keeps do-not-rebook guard both rails", () => {
    for (const agencyRefundedTotalVnd of [900_000, 0]) {
      const order = {
        status: "HELD", holdCode: "H1", pnr: "ABC123",
        bookedTotalPriceVnd: 1_940_362,
        confirmation: { stage: "refund-processing", agencyRefundedTotalVnd },
      };
      expect(recordedRefundBanner(order)?.notice).toContain("không đặt lại");
      const g = orderStatusGuidance(order);
      expect(g.doNotRebook).toBe(true);
      expect(g.mayPay).toBe(false);
    }
  });

  it("non-refund guidance unchanged", () => {
    const g = orderStatusGuidance({
      status: "HELD", holdCode: "H1", pnr: "ABC123",
      bookedTotalPriceVnd: 1_940_362, providerPaymentStatus: "PAID",
      confirmation: { stage: "payment-received" },
    });
    expect(g.doNotRebook).toBe(true);
    expect(g.nextStep).toContain("không đặt lại");
  });
});
