import { describe, expect, it } from "vitest";
import {
  SUPPORT_PROVIDER_PAID_NOTICE, supportAgencyMoneyView,
} from "../src/logic.js";

/** #431: the support-console partial agency-refund notice (#367)
 *  lacked the customer guard the fully-refunded notice and every
 *  customer surface (#413/#421/#427/#429) already carry — staff
 *  could tell the traveller to fly on the old order/ticket or
 *  rebook while the remainder is still being settled. */
describe("#431 support partial agency-refund guard", () => {
  it("partial agency refund: guard against flying/rebooking/collecting again", () => {
    const view = supportAgencyMoneyView({
      state: "partially-refunded", providerPaidAmountVnd: 1_940_362,
      refundedTotalVnd: 900_000, refundableVnd: 1_040_362,
    });
    expect(view.partiallyRefunded).toBe(true);
    expect(view.notice).toContain("hoàn thủ công một phần");
    expect(view.notice).toContain("thủ công qua agency");
    expect(view.notice).toContain("không hứa khách hoàn tự động");
    expect(view.notice).toContain("Không thu lại tiền");
    expect(view.notice).toContain(
      "chưa hướng dẫn khách dựa vào đơn/vé này để làm thủ tục bay");
    expect(view.notice).toContain(
      "đặt lại cho tới khi phần còn lại được xác nhận");
    // No new-trip invitation while the remainder is unsettled.
    expect(view.notice).not.toContain("đặt chuyến mới");
    expect(view.agencyHeldAmountVnd).toBe(1_040_362);
  });

  it("fully refunded agency money keeps its prior guard wording", () => {
    const view = supportAgencyMoneyView({
      state: "refunded", providerPaidAmountVnd: 1_940_362,
      refundedTotalVnd: 1_940_362, refundableVnd: 0,
    });
    expect(view.fullyRefunded).toBe(true);
    expect(view.notice).toContain("không xử lý hủy/hoàn lại");
    expect(view.notice).toContain(
      "không hướng dẫn khách dựa vào đơn/vé này để làm thủ tục bay");
    expect(view.notice).not.toContain("phần còn lại được xác nhận");
  });

  it("unrefunded agency / not-held / gateway money unchanged", () => {
    const unrefunded = supportAgencyMoneyView({
      state: "paid", providerPaidAmountVnd: 1_940_362,
      refundedTotalVnd: 0, refundableVnd: 1_940_362,
    });
    expect(unrefunded.notice).toBe(SUPPORT_PROVIDER_PAID_NOTICE);
    const notHeld = supportAgencyMoneyView({
      state: "provider-paid-not-held", providerPaidAmountVnd: 0,
      refundedTotalVnd: 0, refundableVnd: 0,
    });
    expect(notHeld.notice).toBe(SUPPORT_PROVIDER_PAID_NOTICE);
    const gatewayPartial = supportAgencyMoneyView({
      state: "partially-refunded", providerPaidAmountVnd: 0,
      refundedTotalVnd: 400_000, refundableVnd: 640_000,
    });
    // #443: gateway partial now carries its own guard notice.
    expect(gatewayPartial.notice).toContain(
      "chưa hướng dẫn khách dựa vào đơn/vé này để làm thủ tục bay");
    expect(gatewayPartial.notice).not.toContain("agency");
    expect(gatewayPartial.listSuffix).toBeNull();
  });
});
