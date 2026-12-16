/**
 * #437: partial recorded refund banner on an unticketed order.
 * The gateway branch still read as plain payment reconciliation
 * and neither rail warned against flying on the hold/PNR codes
 * printed right above the notice (that warning existed only for
 * ticketed orders, #413).
 */
import { describe, expect, it } from "vitest";
import { orderStatusGuidance, recordedRefundBanner } from "../src/logic.js";

describe("#437 partial-refund banner, unticketed", () => {
  it("gateway partial: says partial refund, keeps guard, no agency claim", () => {
    const order = {
      status: "HELD",
      confirmation: { stage: "refund-processing", agencyRefundedTotalVnd: 0 },
    };
    const banner = recordedRefundBanner(order);
    expect(banner?.label).toContain("hoàn một phần");
    expect(banner?.notice).toContain("Một phần tiền");
    expect(banner?.notice).toContain("ghi nhận hoàn");
    expect(banner?.notice).toContain("phần còn lại");
    expect(banner?.notice).toContain("KHÔNG thanh toán lại và không đặt lại");
    expect(banner?.notice)
      .toContain("chưa dựa vào mã/đơn này để làm thủ tục bay");
    expect(banner?.notice).toContain("tới khi bộ phận hỗ trợ xác nhận");
    expect(banner?.notice).not.toContain("Agency");
    expect(banner?.notice).not.toContain("agency");
    expect(banner?.notice).not.toContain("đặt chuyến mới");
    const g = orderStatusGuidance(order);
    expect(g.nextStep).toBe(banner?.notice);
    expect(g.doNotRebook).toBe(true);
    expect(g.mayPay).toBe(false);
  });

  it("agency partial: manual remainder kept, same do-not-fly-yet warning", () => {
    const banner = recordedRefundBanner({
      status: "HELD",
      confirmation: { stage: "refund-processing", agencyRefundedTotalVnd: 900_000 },
    });
    expect(banner?.label).toBe("Agency đã ghi nhận hoàn thủ công một phần");
    expect(banner?.notice).toContain("phần còn lại");
    expect(banner?.notice).toContain("không cam kết trước số tiền/thời gian hoàn");
    expect(banner?.notice).toContain("KHÔNG thanh toán lại và không đặt lại");
    expect(banner?.notice)
      .toContain("chưa dựa vào mã/đơn này để làm thủ tục bay");
    expect(banner?.notice).not.toContain("Vé đã xuất");
    expect(banner?.notice).not.toContain("đặt chuyến mới");
  });

  it("ticketed partial and full refund unchanged", () => {
    const ticketed = recordedRefundBanner({
      status: "TICKETED",
      confirmation: { stage: "refund-processing", agencyRefundedTotalVnd: 0 },
    });
    expect(ticketed?.notice).toContain("Vé đã xuất cho đơn này");
    expect(ticketed?.notice).not.toContain("chưa có vé");
    const full = recordedRefundBanner({
      status: "HELD",
      confirmation: { stage: "refunded", agencyRefundedTotalVnd: 0 },
    });
    expect(full?.label).toBe("Đã ghi nhận hoàn tiền đầy đủ");
    expect(full?.notice).toContain("đặt chuyến mới");
    expect(recordedRefundBanner({
      status: "HELD", confirmation: { stage: "ticketing" },
    })).toBeNull();
  });
});
