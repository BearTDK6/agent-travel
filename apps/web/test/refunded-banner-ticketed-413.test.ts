/**
 * #413: web banner/guidance for a TICKETED order with a partial
 * recorded refund — the gateway notice must not read "chưa có vé"
 * and the issued ticket must not read as still flyable (mirrors
 * API nextStep #409, TICKET_ISSUED email #405, itinerary #411).
 */
import { describe, expect, it } from "vitest";
import { orderStatusGuidance, recordedRefundBanner } from "../src/logic.js";

describe("#413 partial-refund banner on a ticketed order", () => {
  it("agency partial: warns not to fly on the ticket yet, keeps guard", () => {
    const order = {
      status: "TICKETED",
      confirmation: { stage: "refund-processing", agencyRefundedTotalVnd: 900_000 },
    };
    const banner = recordedRefundBanner(order);
    expect(banner?.label).toBe("Agency đã ghi nhận hoàn thủ công một phần");
    expect(banner?.notice).toContain("phần còn lại");
    expect(banner?.notice).toContain("không cam kết trước số tiền/thời gian hoàn");
    expect(banner?.notice).toContain("KHÔNG thanh toán lại và không đặt lại");
    expect(banner?.notice).toContain("Vé đã xuất cho đơn này");
    expect(banner?.notice)
      .toContain("chưa dựa vào vé/đơn này để làm thủ tục bay");
    expect(banner?.notice).toContain("tới khi bộ phận hỗ trợ xác nhận");
    expect(banner?.notice).not.toContain("chưa có vé");
    expect(banner?.notice).not.toContain("đặt chuyến mới");
    const g = orderStatusGuidance(order);
    expect(g.nextStep).toBe(banner?.notice);
    expect(g.doNotRebook).toBe(true);
    expect(g.mayPay).toBe(false);
  });

  it("gateway partial: no agency claim, no 'chưa có vé', same warning", () => {
    const order = {
      status: "TICKETED",
      confirmation: { stage: "refund-processing", agencyRefundedTotalVnd: 0 },
    };
    const banner = recordedRefundBanner(order);
    expect(banner?.notice).not.toContain("Agency");
    expect(banner?.notice).not.toContain("agency");
    // #439: gateway ticketed partial now names the partial refund.
    expect(banner?.notice).toContain("Một phần tiền của đơn này đã được ghi nhận hoàn");
    expect(banner?.notice).toContain("KHÔNG thanh toán lại và không đặt lại");
    expect(banner?.notice).toContain("Vé đã xuất cho đơn này");
    expect(banner?.notice)
      .toContain("chưa dựa vào vé/đơn này để làm thủ tục bay");
    expect(banner?.notice).not.toContain("chưa có vé");
    expect(banner?.notice).not.toContain("đặt chuyến mới");
    const g = orderStatusGuidance(order);
    expect(g.nextStep).toBe(banner?.notice);
    expect(g.doNotRebook).toBe(true);
    expect(g.mayPay).toBe(false);
  });

  it("unticketed partial wording unchanged both rails", () => {
    const agency = recordedRefundBanner({
      status: "HELD",
      confirmation: { stage: "refund-processing", agencyRefundedTotalVnd: 900_000 },
    });
    expect(agency?.notice).toContain("hoàn thủ công một phần");
    expect(agency?.notice).not.toContain("Vé đã xuất");
    const gateway = recordedRefundBanner({
      status: "HELD",
      confirmation: { stage: "refund-processing", agencyRefundedTotalVnd: 0 },
    });
    expect(gateway?.notice).toContain("Đơn này chưa có vé.");
    expect(gateway?.notice).not.toContain("Vé đã xuất");
    // No status at all (legacy callers) keeps prior wording.
    expect(recordedRefundBanner({
      confirmation: { stage: "refund-processing" },
    })?.notice).toContain("Đơn này chưa có vé.");
  });

  it("full refund and non-refund stages unchanged", () => {
    const full = recordedRefundBanner({
      status: "TICKETED",
      confirmation: { stage: "refunded", agencyRefundedTotalVnd: 0 },
    });
    expect(full?.notice).toContain("đặt chuyến mới");
    expect(full?.notice).not.toContain("Vé đã xuất cho đơn này");
    expect(recordedRefundBanner({
      status: "TICKETED", confirmation: { stage: "ticketed" },
    })).toBeNull();
  });
});
