/**
 * #409: a TICKETED order with a partial recorded refund lands in
 * the refund-processing stage (it outranks ticketed), so the API
 * nextStep must not claim "chưa có vé" (gateway tail) and must warn
 * not to fly on the issued ticket until support confirms — same
 * guard as the TICKET_ISSUED email (#405). Unticketed wording and
 * the do-not-repay/rebook guard stay unchanged on both rails.
 */
import { describe, expect, it } from "vitest";
import { orderPresentation } from "../src/domain.js";

describe("#409 partial-refund nextStep on a ticketed order", () => {
  it("gateway rail: no 'chưa có vé' claim, ticket not flyable yet", () => {
    const { nextStep, actions } = orderPresentation("TICKETED", {
      confirmationStage: "refund-processing",
      agencyRefundedTotalVnd: 0,
    });
    expect(nextStep).not.toContain("chưa có vé");
    expect(nextStep).toContain("Vé đã xuất cho đơn này");
    expect(nextStep).toContain(
      "chưa dựa vào vé/đơn này để làm thủ tục bay cho tới khi " +
      "bộ phận hỗ trợ xác nhận");
    expect(nextStep).toContain("KHÔNG thanh toán lại và không đặt lại");
    expect(nextStep).not.toContain("Agency");
    expect(nextStep).not.toContain("đặt chuyến mới");
    expect(actions).toEqual(["CONTACT_SUPPORT"]);
  });

  it("agency rail: same ticket guard, agency wording kept", () => {
    const { nextStep, actions } = orderPresentation("TICKETED", {
      providerPaymentRecorded: true,
      confirmationStage: "refund-processing",
      agencyRefundedTotalVnd: 900_000,
    });
    expect(nextStep).toContain("Agency đã ghi nhận hoàn thủ công một phần");
    expect(nextStep).toContain("Vé đã xuất cho đơn này");
    expect(nextStep).toContain("chưa dựa vào vé/đơn này để làm thủ tục bay");
    expect(nextStep).toContain("KHÔNG thanh toán lại và không đặt lại");
    expect(nextStep).not.toContain("đặt chuyến mới");
    expect(actions).toEqual(["CONTACT_SUPPORT"]);
  });

  it("unticketed partial refund keeps prior wording on both rails", () => {
    const gateway = orderPresentation("HELD", {
      confirmationStage: "refund-processing",
      agencyRefundedTotalVnd: 0,
    });
    expect(gateway.nextStep).toContain("Đơn này chưa có vé.");
    expect(gateway.nextStep).not.toContain("Vé đã xuất");
    const agency = orderPresentation("HELD", {
      providerPaymentRecorded: true,
      confirmationStage: "refund-processing",
      agencyRefundedTotalVnd: 900_000,
    });
    expect(agency.nextStep).toContain("hoàn thủ công một phần");
    expect(agency.nextStep).not.toContain("Vé đã xuất");
    expect(agency.nextStep).not.toContain("chưa dựa vào vé");
  });

  it("fully refunded ticketed order keeps the #395 guidance", () => {
    const { nextStep, actions } = orderPresentation("TICKETED", {
      confirmationStage: "refunded",
      agencyRefundedTotalVnd: 0,
    });
    expect(nextStep).toContain("bạn có thể đặt chuyến mới");
    expect(nextStep).not.toContain("chưa có vé");
    expect(actions).toEqual(["SEARCH_AGAIN", "CONTACT_SUPPORT"]);
  });
});
