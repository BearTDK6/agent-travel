/**
 * #439: partial recorded refund banner on a TICKETED order,
 * gateway rail. #437 named the partial refund for unticketed
 * orders, but the ticketed gateway notice still read as plain
 * payment reconciliation ("đang chờ ... đối soát/xử lý hoàn"),
 * as if the money were awaiting ticketing.
 */
import { describe, expect, it } from "vitest";
import { orderStatusGuidance, recordedRefundBanner } from "../src/logic.js";

describe("#439 partial-refund banner, ticketed gateway", () => {
  it("names partial refund, keeps guard + do-not-fly warning", () => {
    const order = {
      status: "TICKETED",
      confirmation: { stage: "refund-processing", agencyRefundedTotalVnd: 0 },
    };
    const banner = recordedRefundBanner(order);
    expect(banner?.label).toContain("hoàn một phần");
    expect(banner?.notice).toContain("Một phần tiền");
    expect(banner?.notice).toContain("ghi nhận hoàn");
    expect(banner?.notice).toContain("phần còn lại");
    expect(banner?.notice)
      .toContain("không cam kết trước số tiền/thời gian hoàn");
    expect(banner?.notice).toContain("KHÔNG thanh toán lại và không đặt lại");
    expect(banner?.notice).toContain("Vé đã xuất cho đơn này");
    expect(banner?.notice)
      .toContain("chưa dựa vào vé/đơn này để làm thủ tục bay");
    expect(banner?.notice).toContain("tới khi bộ phận hỗ trợ xác nhận");
    expect(banner?.notice).not.toContain("Agency");
    expect(banner?.notice).not.toContain("agency");
    expect(banner?.notice).not.toContain("chưa có vé");
    expect(banner?.notice).not.toContain("đặt chuyến mới");
    expect(banner?.notice).not.toContain("đối soát/xử lý hoàn");
    const g = orderStatusGuidance(order);
    expect(g.nextStep).toBe(banner?.notice);
    expect(g.doNotRebook).toBe(true);
    expect(g.mayPay).toBe(false);
  });

  it("agency ticketed, unticketed gateway, full refund unchanged", () => {
    const agency = recordedRefundBanner({
      status: "TICKETED",
      confirmation: { stage: "refund-processing", agencyRefundedTotalVnd: 900_000 },
    });
    expect(agency?.label).toBe("Agency đã ghi nhận hoàn thủ công một phần");
    expect(agency?.notice).toContain("Vé đã xuất cho đơn này");
    const unticketed = recordedRefundBanner({
      status: "HELD",
      confirmation: { stage: "refund-processing", agencyRefundedTotalVnd: 0 },
    });
    expect(unticketed?.notice).toContain("Đơn này chưa có vé.");
    const full = recordedRefundBanner({
      status: "TICKETED",
      confirmation: { stage: "refunded", agencyRefundedTotalVnd: 0 },
    });
    expect(full?.label).toBe("Đã ghi nhận hoàn tiền đầy đủ");
    expect(full?.notice).toContain("đặt chuyến mới");
    expect(recordedRefundBanner({
      status: "TICKETED", confirmation: { stage: "ticketing" },
    })).toBeNull();
  });
});
