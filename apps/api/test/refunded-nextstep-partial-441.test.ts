/**
 * #441: the web banner already names a partial gateway refund
 * (#437 unticketed / #439 ticketed), but the API nextStep for the
 * refund-processing stage still read as plain payment
 * reconciliation ("đang chờ ... đối soát/xử lý hoàn"), and the
 * unticketed branch on both rails never warned not to fly on the
 * printed hold/PNR codes yet. Mirror the banner wording here.
 */
import { describe, expect, it } from "vitest";
import { orderPresentation } from "../src/domain.js";

describe("#441 partial-refund API nextStep", () => {
  it("gateway unticketed: names the partial refund, keeps guards", () => {
    const { nextStep, actions } = orderPresentation("HELD", {
      confirmationStage: "refund-processing",
      agencyRefundedTotalVnd: 0,
    });
    expect(nextStep).toContain("Một phần tiền của đơn này đã được ghi nhận hoàn");
    expect(nextStep).toContain("phần còn lại bộ phận hỗ trợ đang xử lý");
    expect(nextStep).toContain("không cam kết trước số tiền/thời gian hoàn");
    expect(nextStep).not.toContain("đối soát/xử lý hoàn");
    expect(nextStep).not.toContain("Agency");
    expect(nextStep).toContain("KHÔNG thanh toán lại và không đặt lại");
    expect(nextStep).toContain("Đơn này chưa có vé.");
    expect(nextStep).toContain(
      "chưa dựa vào mã/đơn này để làm thủ tục bay cho tới khi " +
      "bộ phận hỗ trợ xác nhận");
    expect(nextStep).not.toContain("đặt chuyến mới");
    expect(actions).toEqual(["CONTACT_SUPPORT"]);
  });

  it("gateway ticketed: names the partial refund, ticket guard kept", () => {
    const { nextStep, actions } = orderPresentation("TICKETED", {
      confirmationStage: "refund-processing",
      agencyRefundedTotalVnd: 0,
    });
    expect(nextStep).toContain("Một phần tiền của đơn này đã được ghi nhận hoàn");
    expect(nextStep).not.toContain("đối soát/xử lý hoàn");
    expect(nextStep).not.toContain("Agency");
    expect(nextStep).not.toContain("chưa có vé");
    expect(nextStep).toContain("Vé đã xuất cho đơn này");
    expect(nextStep).toContain("chưa dựa vào vé/đơn này để làm thủ tục bay");
    expect(nextStep).toContain("KHÔNG thanh toán lại và không đặt lại");
    expect(nextStep).not.toContain("đặt chuyến mới");
    expect(actions).toEqual(["CONTACT_SUPPORT"]);
  });

  it("agency unticketed: manual wording kept, do-not-fly guard added", () => {
    const { nextStep, actions } = orderPresentation("HELD", {
      providerPaymentRecorded: true,
      confirmationStage: "refund-processing",
      agencyRefundedTotalVnd: 900_000,
    });
    expect(nextStep).toContain("Agency đã ghi nhận hoàn thủ công một phần");
    expect(nextStep).toContain("không cam kết trước số tiền/thời gian hoàn");
    expect(nextStep).toContain("KHÔNG thanh toán lại và không đặt lại");
    expect(nextStep).toContain(
      "chưa dựa vào mã/đơn này để làm thủ tục bay cho tới khi " +
      "bộ phận hỗ trợ xác nhận");
    expect(nextStep).not.toContain("Vé đã xuất");
    expect(nextStep).not.toContain("đặt chuyến mới");
    expect(actions).toEqual(["CONTACT_SUPPORT"]);
  });

  it("fully refunded and non-refund stages keep prior guidance", () => {
    const full = orderPresentation("HELD", {
      confirmationStage: "refunded", agencyRefundedTotalVnd: 0,
    });
    expect(full.nextStep).toContain("bạn có thể đặt chuyến mới");
    expect(full.actions).toEqual(["SEARCH_AGAIN", "CONTACT_SUPPORT"]);
    // #329 support-owned non-refund stage keeps reconciliation wording.
    const support = orderPresentation("HELD", {
      confirmationStage: "late-payment-support",
      agencyRefundedTotalVnd: 0,
    });
    expect(support.nextStep).toContain("đối soát/xử lý hoàn");
  });
});
